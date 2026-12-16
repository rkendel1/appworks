// Command go-program reads a Go module with Go's own type checker and SSA form and writes, for each entry function, what
// it does: the calls it makes (with how each was resolved), the database statements, external calls, goroutines and
// channel sends it reaches, where every value those effects use comes from, the conditions under which each effect is
// reached, and the transaction each statement runs on. It reads source only: no package of the module is built into a
// binary or run.
//
// Output: JSON, format appworks.go-program/1, on stdout or -out. Every fact carries the source location it was read at.
// What the analysis cannot establish is reported as such (origin kind "unresolved", call dispatch "unresolved"), never
// dropped and never assumed to be harmless.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"golang.org/x/tools/go/callgraph"
	"golang.org/x/tools/go/callgraph/cha"
	"golang.org/x/tools/go/callgraph/vta"
	"golang.org/x/tools/go/packages"
	"golang.org/x/tools/go/ssa"
	"golang.org/x/tools/go/ssa/ssautil"
)

const format = "appworks.go-program/1"
const analyzer = "appworks-go-program@1"

func main() {
	dir := flag.String("dir", ".", "module root")
	entriesFile := flag.String("entries", "", "file of function ids (function:<dir>:<Recv.Name>), one per line")
	out := flag.String("out", "", "output file (default stdout)")
	maxDepth := flag.Int("depth", 14, "deepest call chain followed from an entry")
	decideNil := flag.Bool("decide-nil", true, "skip a branch on a nil comparison the call string decides (recorded under pruned); false follows every branch")
	flag.Parse()

	root, err := filepath.Abs(*dir)
	must(err)
	cfg := &packages.Config{Mode: packages.LoadSyntax | packages.NeedModule, Dir: root, Tests: false, Env: append(os.Environ(), "CGO_ENABLED=0")}
	pkgs, err := packages.Load(cfg, "./...")
	must(err)
	var loadErrors []string
	packages.Visit(pkgs, nil, func(p *packages.Package) {
		for _, e := range p.Errors {
			loadErrors = append(loadErrors, e.Error())
		}
	})
	module := ""
	for _, p := range pkgs {
		if p.Module != nil {
			module = p.Module.Path
			break
		}
	}
	prog, ssaPkgs := ssautil.Packages(pkgs, ssa.InstantiateGenerics)
	prog.Build()

	a := newAnalysis(prog, root, module, *maxDepth)
	a.decideNil = *decideNil
	for _, p := range ssaPkgs {
		if p != nil {
			a.own[p] = true
		}
	}
	a.index()
	a.cg = vta.CallGraph(a.allFunctions(), cha.CallGraph(prog))
	a.cg.DeleteSyntheticNodes()

	var ids []string
	if *entriesFile != "" {
		b, err := os.ReadFile(*entriesFile)
		must(err)
		for _, l := range strings.Split(string(b), "\n") {
			if l = strings.TrimSpace(l); l != "" {
				ids = append(ids, l)
			}
		}
	}
	doc := Document{Format: format, Analyzer: analyzer, Module: module, Sources: sourceFiles(root, pkgs), LoadErrors: loadErrors, Limits: limits(*maxDepth)}
	byID := map[string]*ssa.Function{}
	for _, f := range a.sorted() {
		if _, dup := byID[a.id(f)]; !dup {
			byID[a.id(f)] = f
		}
	}
	for _, id := range ids {
		f := byID[id]
		if f == nil {
			doc.Missing = append(doc.Missing, id)
			continue
		}
		doc.Entries = append(doc.Entries, a.explore(f))
	}
	doc.Principals = a.principalKeys()
	doc.Exhausted = a.exhausted
	doc.Async = a.asyncInventory()
	doc.Unresolved = a.unresolvedInventory()
	b, err := json.Marshal(doc)
	must(err)
	sum := sha256.Sum256(b)
	doc.Digest = "sha256:" + hex.EncodeToString(sum[:])
	b, err = json.MarshalIndent(doc, "", " ")
	must(err)
	if *out == "" {
		os.Stdout.Write(b)
	} else {
		must(os.WriteFile(*out, b, 0o644))
	}
}

// sourceFiles: every file the analysis read (the module's Go files under the build configuration used, go.mod, go.sum),
// by path from the module root, with its sha256. A consumer checks them against the checkout it joins this output to.
func sourceFiles(root string, pkgs []*packages.Package) map[string]string {
	out := map[string]string{}
	add := func(abs string) {
		rel, err := filepath.Rel(root, abs)
		if err != nil || strings.HasPrefix(rel, "..") {
			return
		}
		b, err := os.ReadFile(abs)
		if err != nil {
			return
		}
		sum := sha256.Sum256(b)
		out[filepath.ToSlash(rel)] = "sha256:" + hex.EncodeToString(sum[:])
	}
	packages.Visit(pkgs, nil, func(p *packages.Package) {
		for _, f := range p.GoFiles {
			add(f)
		}
	})
	for _, f := range []string{"go.mod", "go.sum"} {
		if _, err := os.Stat(filepath.Join(root, f)); err == nil {
			add(filepath.Join(root, f))
		}
	}
	return out
}

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func limits(depth int) []string {
	return []string{
		fmt.Sprintf("call chains are followed to depth %d from each entry; a longer chain is reported as truncated", depth),
		"interface and function-value calls are resolved with VTA over the whole module: every implementation whose value can reach the call is a candidate; which one runs depends on configuration and is not decided",
		"a value returned as nil or zero together with a non-nil error is not counted among what a call returns: the code read checks the error first (not verified per call)",
		"a struct field's value is taken from the stores to that field of the same allocation, and from stores to that field (same struct type) in functions on the path, which are reported as conditional",
		"external packages are read by their types only: their results are classified by a fixed list (generated, pure, data, network, filesystem) or reported unresolved",
		"slices are followed through literals, append (including append loops) and re-slicing, with every element of a slice standing for any of them (conditional); maps are not tracked: a value read from one is unresolved",
		"a function-value call runs the closures bound to it on the call string when they resolve; otherwise every closure VTA finds is a candidate",
		"a branch on x == nil or x != nil is decided on a call string only when every value x can be there is an address, a made value or a nil constant, every store to a loaded field is in the literal that made the object, and no store through a pointer elsewhere sets that field to anything else; the other branch is then not followed there and the decision is listed under pruned. Stores the memory model does not see (reflection, decoders, unsafe) could make a decision wrong",
		"the principal is the value of a context key that the module also sets with context.WithValue and whose name names a user, principal, subject, actor or claims; this is a reading of the code, not of the authentication scheme",
	}
}

// Document is the output.
type Document struct {
	Format   string `json:"format"`
	Analyzer string `json:"analyzer"`
	Module   string `json:"module"`
	// Sources: the files read, path -> sha256 (see sourceFiles).
	Sources    map[string]string `json:"sources"`
	Entries    []*Entry          `json:"entries"`
	Missing    []string          `json:"missing,omitempty"`
	Principals []Principal       `json:"principals"`
	Async      []AsyncSite       `json:"async"`
	Unresolved UnresolvedSum     `json:"unresolved"`
	LoadErrors []string          `json:"loadErrors,omitempty"`
	Exhausted  int               `json:"budgetExhausted"`
	Limits     []string          `json:"limits"`
	Digest     string            `json:"digest,omitempty"`
}

type Entry struct {
	Function  string     `json:"function"`
	At        string     `json:"at"`
	Effects   []*Effect  `json:"effects"`
	Calls     []CallEdge `json:"calls"`
	Truncated []string   `json:"truncated,omitempty"`
	// Pruned: nil comparisons decided on some call string, whose other branch was not followed there.
	Pruned []Pruned `json:"pruned,omitempty"`
}

type Pruned struct {
	At        string `json:"at"`
	Function  string `json:"function"`
	Condition string `json:"condition"`
	// Always: the outcome on every call string that decided it (true: the condition holds).
	Always bool `json:"always"`
}

type CallEdge struct {
	From       string   `json:"from"`
	At         string   `json:"at"`
	Callee     string   `json:"callee"`
	Dispatch   string   `json:"dispatch"` // static | interface | dynamic | external | unresolved
	Candidates []string `json:"candidates,omitempty"`
	Class      string   `json:"class,omitempty"` // for external and unresolved calls: data | authorization | network | filesystem | async | lifecycle | none-known | unknown
	Async      bool     `json:"async,omitempty"`
}

type Effect struct {
	Kind        string        `json:"kind"` // sql | network | filesystem | goroutine | channel-send
	At          string        `json:"at"`
	Function    string        `json:"function"`
	Method      string        `json:"method"`
	Path        []Step        `json:"path"`
	Args        [][]Origin    `json:"args,omitempty"`
	Spread      []Origin      `json:"spread,omitempty"`
	Statement   []Origin      `json:"statement,omitempty"`
	Executor    *Executor     `json:"executor,omitempty"`
	Guards      []Guard       `json:"guards"`
	Async       *AsyncContext `json:"async,omitempty"`
	Target      string        `json:"target,omitempty"`
	Description string        `json:"description,omitempty"`
}

type Step struct {
	Function   string `json:"function"`
	At         string `json:"at,omitempty"` // the call into the next step
	Dispatch   string `json:"dispatch,omitempty"`
	Candidates int    `json:"candidates,omitempty"`
	Async      bool   `json:"async,omitempty"`
}

type AsyncContext struct {
	Via string `json:"via"` // goroutine | channel
	At  string `json:"at"`
}

type Executor struct {
	Kind     string   `json:"kind"` // transaction | database | connection | unknown
	Begin    []string `json:"begin,omitempty"`
	Commit   []string `json:"commit,omitempty"`
	Rollback []string `json:"rollback,omitempty"`
	Deferred bool     `json:"deferredRollback,omitempty"`
	Detail   string   `json:"detail,omitempty"`
}

type Guard struct {
	At       string   `json:"at"`
	Function string   `json:"function"`
	Text     string   `json:"text"`
	Taken    bool     `json:"taken"`           // the effect is reached when the condition holds (false: when it does not)
	Other    string   `json:"other,omitempty"` // what the other outcome does: returns-error | returns
	Clauses  []Clause `json:"clauses"`         // the condition's parts, for && and ||
}

type Clause struct {
	At       string     `json:"at"`
	Kind     string     `json:"kind"`               // comparison | error-check | nil-check | call | other
	Operands [][]Origin `json:"operands,omitempty"` // for a comparison or call: where each operand comes from
}

type Origin struct {
	Kind        string   `json:"kind"` // principal | input | constant | generated | database | context | service | global | function | unresolved | derived
	Detail      string   `json:"detail"`
	At          string   `json:"at,omitempty"`
	Through     []string `json:"through,omitempty"`
	Conditional bool     `json:"conditional,omitempty"`
	Key         []Origin `json:"key,omitempty"` // database: the arguments of the query that read it
}

type Principal struct {
	Key    string   `json:"key"`
	SetAt  []string `json:"setAt"`
	ReadIn []string `json:"readIn"`
	Basis  string   `json:"basis"`
}

type AsyncSite struct {
	Kind      string   `json:"kind"` // goroutine | channel
	At        string   `json:"at"`
	Function  string   `json:"function"`
	Target    string   `json:"target,omitempty"`
	Channel   string   `json:"channel,omitempty"`
	Buffer    string   `json:"buffer,omitempty"`
	Senders   []string `json:"senders,omitempty"`
	Receivers []string `json:"receivers,omitempty"`
	Drop      []string `json:"dropOnFull,omitempty"`
	Storage   string   `json:"storage"`
}

type UnresolvedSum struct {
	Total   int            `json:"total"`
	ByClass map[string]int `json:"byClass"`
	Sites   []CallEdge     `json:"sites"`
}

func (a *analysis) principalKeys() []Principal {
	var out []Principal
	for k, p := range a.principals {
		p.Key = k
		sort.Strings(p.SetAt)
		sort.Strings(p.ReadIn)
		out = append(out, *p)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

var _ = token.NoPos
var _ types.Type
var _ callgraph.Graph
