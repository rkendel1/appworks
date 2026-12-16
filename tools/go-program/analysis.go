package main

import (
	"fmt"
	"go/constant"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"golang.org/x/tools/go/callgraph"
	"golang.org/x/tools/go/ssa"
	"golang.org/x/tools/go/ssa/ssautil"
)

// frame: a function on the current call string, entered by site (nil for the entry).
type frame struct {
	fn   *ssa.Function
	site ssa.CallInstruction
}

type ctx []frame

func (c ctx) push(fn *ssa.Function, site ssa.CallInstruction) ctx {
	n := make(ctx, len(c), len(c)+1)
	copy(n, c)
	return append(n, frame{fn, site})
}

func (c ctx) top() *ssa.Function {
	if len(c) == 0 {
		return nil
	}
	return c[len(c)-1].fn
}

func (c ctx) key() string {
	var b strings.Builder
	for _, f := range c {
		fmt.Fprintf(&b, "%p,", f.site)
	}
	return b.String()
}

// prefixFor: the call string ending in fn, if fn is on it.
func (c ctx) prefixFor(fn *ssa.Function) (ctx, bool) {
	for i := len(c) - 1; i >= 0; i-- {
		if c[i].fn == fn {
			return c[:i+1], true
		}
	}
	return nil, false
}

type analysis struct {
	decideNil  bool // follow only the branch a decided nil comparison takes
	allReturns bool // keep returns that pair a zero value with an error (deciding nil comparisons needs every return)
	prog       *ssa.Program
	root       string
	module     string
	maxDepth   int
	own        map[*ssa.Package]bool
	functions  map[*ssa.Function]bool
	cg         *callgraph.Graph
	fieldStore map[string][]*ssa.Store // "<struct type>#<field>" -> stores through FieldAddr
	scans      []*ssa.Call             // calls to (*sql.Row(s)).Scan
	withValue  map[string][]string     // context key -> where context.WithValue sets it
	principals map[string]*Principal
	lines      map[string][]string
	stack      map[string]bool
	steps      int
	unresolved map[string]CallEdge
	cdepth     int
	order      []*ssa.Function
	budget     int
	exhausted  int
	scanIndex  map[ssa.Value][]scanHit
	cache      map[string][]Origin
}

type scanHit struct {
	call  *ssa.Call
	index int
	field string // "" for the allocation itself
}

const queryBudget = 8000

// begin starts one top-level question (where does this value come from), with its own step budget.
func (a *analysis) begin() { a.budget = queryBudget }

func newAnalysis(prog *ssa.Program, root, module string, depth int) *analysis {
	return &analysis{prog: prog, root: root, module: module, maxDepth: depth, own: map[*ssa.Package]bool{}, functions: map[*ssa.Function]bool{}, fieldStore: map[string][]*ssa.Store{}, withValue: map[string][]string{}, principals: map[string]*Principal{}, lines: map[string][]string{}, cache: map[string][]Origin{}, stack: map[string]bool{}, unresolved: map[string]CallEdge{}}
}

func (a *analysis) mine(f *ssa.Function) bool {
	if f == nil || f.Blocks == nil {
		return false
	}
	p := f.Pkg
	if p == nil && f.Origin() != nil {
		p = f.Origin().Pkg
	}
	for p == nil && f.Parent() != nil {
		f = f.Parent()
		p = f.Pkg
	}
	return p != nil && a.own[p]
}

func (a *analysis) allFunctions() map[*ssa.Function]bool { return a.functions }

// sorted: the module's functions in a stable order (by position, then id), so output does not depend on map order.
func (a *analysis) sorted() []*ssa.Function {
	if a.order != nil {
		return a.order
	}
	for f := range a.functions {
		a.order = append(a.order, f)
	}
	sort.Slice(a.order, func(i, j int) bool {
		pi, pj := a.pos(a.order[i].Pos()), a.pos(a.order[j].Pos())
		if pi != pj {
			return pi < pj
		}
		return a.order[i].String() < a.order[j].String()
	})
	return a.order
}

func (a *analysis) index() {
	for f := range ssautil.AllFunctions(a.prog) {
		if !a.mine(f) {
			continue
		}
		a.functions[f] = true
	}
	for _, f := range a.sorted() {
		for _, b := range f.Blocks {
			for _, ins := range b.Instrs {
				switch i := ins.(type) {
				case *ssa.Store:
					if fa, ok := i.Addr.(*ssa.FieldAddr); ok {
						k := fieldKey(fa)
						a.fieldStore[k] = append(a.fieldStore[k], i)
					}
				case *ssa.Call:
					c := i.Common()
					if c.IsInvoke() {
						continue
					}
					if fn := c.StaticCallee(); fn != nil {
						name := qualified(fn)
						if name == "(*database/sql.Row).Scan" || name == "(*database/sql.Rows).Scan" {
							a.scans = append(a.scans, i)
						}
						if name == "context.WithValue" && len(c.Args) == 3 {
							k := a.keyName(c.Args[1])
							a.withValue[k] = append(a.withValue[k], a.pos(i.Pos()))
						}
					}
				}
			}
		}
	}
}

func fieldKey(fa *ssa.FieldAddr) string {
	st := structOf(fa.X.Type())
	if st == nil {
		return fmt.Sprintf("?#%d", fa.Field)
	}
	return fmt.Sprintf("%s#%s", types.TypeString(deref(fa.X.Type()), nil), st.Field(fa.Field).Name())
}

func deref(t types.Type) types.Type {
	if p, ok := types.Unalias(t).Underlying().(*types.Pointer); ok {
		return p.Elem()
	}
	return t
}

func structOf(t types.Type) *types.Struct {
	s, _ := deref(t).Underlying().(*types.Struct)
	return s
}

func qualified(f *ssa.Function) string {
	if f.Origin() != nil {
		f = f.Origin()
	}
	return f.RelString(nil)
}

// id: the graph's function id, function:<dir>:<Recv.Name>, with $n for a closure.
func (a *analysis) id(f *ssa.Function) string {
	if f.Origin() != nil {
		f = f.Origin()
	}
	suffix := ""
	for f.Parent() != nil {
		name := f.Name()
		if i := strings.LastIndex(name, "$"); i >= 0 {
			suffix = name[i:] + suffix
		}
		f = f.Parent()
	}
	dir := "?"
	if f.Pkg != nil {
		path := f.Pkg.Pkg.Path()
		if path == a.module {
			dir = "."
		} else if strings.HasPrefix(path, a.module+"/") {
			dir = strings.TrimPrefix(path, a.module+"/")
		} else {
			dir = path
		}
	}
	name := f.Name()
	if r := f.Signature.Recv(); r != nil {
		t := deref(r.Type())
		if n, ok := types.Unalias(t).(*types.Named); ok {
			name = n.Obj().Name() + "." + name
		}
	}
	return "function:" + dir + ":" + name + suffix
}

func (a *analysis) pos(p token.Pos) string {
	if !p.IsValid() {
		return ""
	}
	q := a.prog.Fset.Position(p)
	rel, err := filepath.Rel(a.root, q.Filename)
	if err != nil || strings.HasPrefix(rel, "..") {
		rel = q.Filename
	}
	return fmt.Sprintf("%s:%d", filepath.ToSlash(rel), q.Line)
}

func (a *analysis) line(p token.Pos) string {
	if !p.IsValid() {
		return ""
	}
	q := a.prog.Fset.Position(p)
	ls, ok := a.lines[q.Filename]
	if !ok {
		b, _ := os.ReadFile(q.Filename)
		ls = strings.Split(string(b), "\n")
		a.lines[q.Filename] = ls
	}
	if q.Line-1 < len(ls) {
		return strings.TrimSpace(ls[q.Line-1])
	}
	return ""
}

func instrPos(i ssa.Instruction) token.Pos {
	if p := i.Pos(); p.IsValid() {
		return p
	}
	if v, ok := i.(ssa.Value); ok {
		if p := v.Pos(); p.IsValid() {
			return p
		}
	}
	return i.Parent().Pos()
}

// ---- values -------------------------------------------------------------------------------------------------------------

// def: a terminal value a resolution reached, with the call string it lives in.
type def struct {
	v       ssa.Value
	c       ctx
	through []string
	cond    bool
	hint    map[string][]def // fields of a lookup struct passed to the call that produced this value
	field   []string         // for an entry parameter or an unresolved object: the field path loaded from it
}

const maxResolve = 120

// resolve walks a value back through copies, parameters, returns, phis and memory to the values it can be.
func (a *analysis) resolve(v ssa.Value, c ctx, depth int) []def {
	if depth > maxResolve {
		return []def{{v: v, c: c, through: []string{"resolution depth exceeded"}}}
	}
	k := fmt.Sprintf("%p|%s", v, c.key())
	if a.stack[k] {
		return nil
	}
	if a.budget <= 0 {
		a.exhausted++
		return []def{{v: v, c: c, through: []string{"analysis budget for this value exhausted"}}}
	}
	a.budget--
	a.stack[k] = true
	defer delete(a.stack, k)
	a.steps++
	switch x := v.(type) {
	case *ssa.Parameter:
		fn := x.Parent()
		if c.top() != fn {
			return []def{{v: x, c: c}}
		}
		f := c[len(c)-1]
		if f.site == nil {
			return []def{{v: x, c: c}}
		}
		arg := argFor(f.site.Common(), fn, x)
		if arg == nil {
			return []def{{v: x, c: c, through: []string{"argument not mapped"}}}
		}
		return note(a.resolve(arg, c[:len(c)-1], depth+1), fmt.Sprintf("parameter %s of %s", x.Name(), a.short(fn)))
	case *ssa.FreeVar:
		fn := x.Parent()
		parent := fn.Parent()
		for i, fv := range fn.FreeVars {
			if fv != x || parent == nil {
				continue
			}
			for _, b := range parent.Blocks {
				for _, ins := range b.Instrs {
					if mc, ok := ins.(*ssa.MakeClosure); ok && mc.Fn == fn && i < len(mc.Bindings) {
						pc, ok := c.prefixFor(parent)
						if !ok {
							pc = nil
						}
						return note(a.resolve(mc.Bindings[i], pc, depth+1), "captured by closure "+a.short(fn))
					}
				}
			}
		}
		return []def{{v: x, c: c}}
	case *ssa.Phi:
		var out []def
		for _, e := range x.Edges {
			for _, d := range a.resolve(e, c, depth+1) {
				d.cond = d.cond || len(x.Edges) > 1
				out = append(out, d)
			}
		}
		return dedupe(out)
	case *ssa.ChangeType:
		return a.resolve(x.X, c, depth+1)
	case *ssa.Convert:
		return a.resolve(x.X, c, depth+1)
	case *ssa.MultiConvert:
		return a.resolve(x.X, c, depth+1)
	case *ssa.MakeInterface:
		return a.resolve(x.X, c, depth+1)
	case *ssa.ChangeInterface:
		return a.resolve(x.X, c, depth+1)
	case *ssa.TypeAssert:
		return a.resolve(x.X, c, depth+1)
	case *ssa.SliceToArrayPointer:
		return a.resolve(x.X, c, depth+1)
	case *ssa.Extract:
		switch t := x.Tuple.(type) {
		case *ssa.Next:
			if r, ok := t.Iter.(*ssa.Range); ok && x.Index == 1 {
				if ds := a.sentOn(r.X, c, depth); ds != nil {
					return ds
				}
			}
		case *ssa.UnOp:
			if t.Op == token.ARROW && x.Index == 0 {
				if ds := a.sentOn(t.X, c, depth); ds != nil {
					return ds
				}
			}
		case *ssa.Call:
			return a.callResult(t, x.Index, c, depth)
		case *ssa.TypeAssert:
			if x.Index == 0 {
				return a.resolve(t.X, c, depth+1)
			}
		}
		return []def{{v: x, c: c}}
	case *ssa.Call:
		return a.callResult(x, 0, c, depth)
	case *ssa.UnOp:
		if x.Op == token.MUL {
			if ia, ok := x.X.(*ssa.IndexAddr); ok {
				if ds := a.sliceElements(ia.X, c, depth); len(ds) > 0 {
					return note(ds, "an element of a slice")
				}
				// a slice an external call returned (strings.Split(name, "/")): its elements are of that result
				var ext []def
				for _, d := range a.resolve(ia.X, c, depth+1) {
					if call, ok := d.v.(*ssa.Call); ok {
						if _, kind := a.callees(call); kind == "external" {
							ext = append(ext, d)
						}
					}
				}
				if len(ext) > 0 {
					return note(ext, "an element of the slice it returns")
				}
			}
			return a.load(x.X, nil, c, depth)
		}
		if x.Op == token.ARROW {
			if ds := a.sentOn(x.X, c, depth); ds != nil {
				return ds
			}
		}
		return []def{{v: x, c: c}}
	case *ssa.Field:
		// A field of a struct value: when the struct was loaded from memory, the field's own stores.
		if u, ok := x.X.(*ssa.UnOp); ok && u.Op == token.MUL {
			st := structOf(u.X.Type())
			if st != nil {
				return a.load(u.X, []string{st.Field(x.Field).Name()}, c, depth)
			}
		}
		st := structOf(x.X.Type())
		name := "?"
		if st != nil {
			name = st.Field(x.Field).Name()
		}
		var out []def
		for _, d := range a.resolve(x.X, c, depth+1) {
			d.field = append(append([]string{}, d.field...), name)
			out = append(out, d)
		}
		return out
	}
	return []def{{v: v, c: c}}
}

func note(ds []def, s string) []def {
	for i := range ds {
		ds[i].through = append([]string{s}, ds[i].through...)
	}
	return ds
}

func dedupe(ds []def) []def {
	seen := map[string]bool{}
	var out []def
	for _, d := range ds {
		k := fmt.Sprintf("%p|%s|%s|%v", d.v, d.c.key(), strings.Join(d.field, "."), d.cond)
		if !seen[k] {
			seen[k] = true
			out = append(out, d)
		}
	}
	return out
}

// argFor: the call's argument bound to parameter p of fn.
func argFor(cc *ssa.CallCommon, fn *ssa.Function, p *ssa.Parameter) ssa.Value {
	idx := -1
	for i, q := range fn.Params {
		if q == p {
			idx = i
		}
	}
	if idx < 0 {
		return nil
	}
	if cc.IsInvoke() {
		if idx == 0 {
			return cc.Value
		}
		idx--
	}
	if idx < len(cc.Args) {
		return cc.Args[idx]
	}
	return nil
}

// callees: the functions a call can run, and how that was decided.
func (a *analysis) callees(site ssa.CallInstruction) ([]*ssa.Function, string) {
	cc := site.Common()
	if f := cc.StaticCallee(); f != nil {
		if f.Blocks == nil || !a.mine(f) {
			return []*ssa.Function{f}, "external"
		}
		return []*ssa.Function{f}, "static"
	}
	var out []*ssa.Function
	if n := a.cg.Nodes[site.Parent()]; n != nil {
		for _, e := range n.Out {
			if e.Site == site && e.Callee.Func != nil {
				out = append(out, e.Callee.Func)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return a.id(out[i]) < a.id(out[j]) })
	kind := "dynamic"
	if cc.IsInvoke() {
		kind = "interface"
	}
	if len(out) == 0 && cc.IsInvoke() {
		// no implementation's value is seen reaching the call: every module type implementing the interface, by type only
		for _, f := range a.implementations(cc) {
			out = append(out, f)
		}
		if len(out) > 0 {
			return out, "interface-by-type"
		}
	}
	if len(out) == 0 {
		return nil, "unresolved"
	}
	return out, kind
}

// implementations: the methods of module types that implement the call's interface, by method set.
func (a *analysis) implementations(cc *ssa.CallCommon) []*ssa.Function {
	iface, ok := cc.Value.Type().Underlying().(*types.Interface)
	if !ok {
		return nil
	}
	var out []*ssa.Function
	seen := map[*ssa.Function]bool{}
	for p := range a.own {
		for _, m := range p.Members {
			tm, ok := m.(*ssa.Type)
			if !ok {
				continue
			}
			for _, t := range []types.Type{tm.Type(), types.NewPointer(tm.Type())} {
				if _, isIface := t.Underlying().(*types.Interface); isIface || !types.Implements(t, iface) {
					continue
				}
				ms := a.prog.MethodSets.MethodSet(t)
				if sel := ms.Lookup(cc.Method.Pkg(), cc.Method.Name()); sel != nil {
					if f := a.prog.MethodValue(sel); f != nil && !seen[f] && a.mine(f) {
						seen[f] = true
						out = append(out, f)
					}
				}
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return a.id(out[i]) < a.id(out[j]) })
	return out
}

func (a *analysis) callResult(call *ssa.Call, index int, c ctx, depth int) []def {
	fns, kind := a.callees(call)
	if kind == "external" || kind == "unresolved" {
		return []def{{v: call, c: c, through: resultNote(index)}}
	}
	hint := a.lookupHint(call, c, depth)
	var out []def
	for _, fn := range fns {
		if !a.mine(fn) {
			out = append(out, def{v: call, c: c, through: resultNote(index), hint: hint})
			continue
		}
		if len(c) > a.maxDepth {
			out = append(out, def{v: call, c: c, through: []string{"call depth exceeded"}})
			continue
		}
		inner := c.push(fn, call)
		returns := 0
		for _, b := range fn.Blocks {
			if r, ok := b.Instrs[len(b.Instrs)-1].(*ssa.Return); ok && index < len(r.Results) && (a.allReturns || !withError(r, index)) {
				returns++
			}
		}
		for _, b := range fn.Blocks {
			if r, ok := b.Instrs[len(b.Instrs)-1].(*ssa.Return); ok && index < len(r.Results) {
				if !a.allReturns && withError(r, index) {
					continue
				}
				for _, d := range a.resolve(r.Results[index], inner, depth+1) {
					d.cond = d.cond || len(fns) > 1 || returns > 1
					if hint != nil && d.hint == nil {
						d.hint = hint
					}
					d.through = append([]string{"returned by " + a.short(fn)}, d.through...)
					out = append(out, d)
				}
			}
		}
	}
	return dedupe(out)
}

// sentOn: for a receive from a package channel, the values sent on it by functions on the current call string (the
// sender this exploration came through). Nil when there is none: the value stays unresolved.
func (a *analysis) sentOn(ch ssa.Value, c ctx, depth int) []def {
	u, ok := ch.(*ssa.UnOp)
	if !ok || u.Op != token.MUL {
		return nil
	}
	g, ok := u.X.(*ssa.Global)
	if !ok {
		return nil
	}
	var out []def
	for i := len(c) - 1; i >= 0; i-- {
		f := c[i].fn
		for _, b := range f.Blocks {
			for _, ins := range b.Instrs {
				var sent []ssa.Value
				switch s := ins.(type) {
				case *ssa.Send:
					if l, ok := s.Chan.(*ssa.UnOp); ok && l.X == g {
						sent = append(sent, s.X)
					}
				case *ssa.Select:
					for _, st := range s.States {
						if l, ok := st.Chan.(*ssa.UnOp); ok && l.X == g && st.Dir == types.SendOnly {
							sent = append(sent, st.Send)
						}
					}
				}
				for _, v := range sent {
					out = append(out, note(a.resolve(v, c[:i+1], depth+1), fmt.Sprintf("sent on %s at %s", g.Name(), a.pos(ins.Pos())))...)
				}
			}
		}
	}
	return out
}

// sliceElements: the values a slice can hold, from the appends and literals that built it. Nil when it was built
// some other way.
func (a *analysis) sliceElements(v ssa.Value, c ctx, depth int) []def {
	k := fmt.Sprintf("elements|%p|%s", v, c.key())
	if a.stack[k] || depth > maxResolve {
		return nil // an append loop: the slice's earlier elements are already being collected
	}
	a.stack[k] = true
	defer delete(a.stack, k)
	var out []def
	for _, d := range a.resolve(v, c, depth+1) {
		switch x := d.v.(type) {
		case *ssa.Call:
			b, ok := x.Call.Value.(*ssa.Builtin)
			if !ok || b.Name() != "append" {
				continue
			}
			out = append(out, a.sliceElements(x.Call.Args[0], d.c, depth+1)...)
			for _, e := range x.Call.Args[1:] {
				if sl, ok := e.(*ssa.Slice); ok {
					if al, ok := sl.X.(*ssa.Alloc); ok {
						out = append(out, a.elements(al, d.c, depth+1)...)
						continue
					}
				}
				out = append(out, a.sliceElements(e, d.c, depth+1)...)
			}
		case *ssa.Slice:
			if al, ok := x.X.(*ssa.Alloc); ok {
				out = append(out, a.elements(al, d.c, depth+1)...)
			} else {
				// a re-slice (values[i:j]) holds elements of the slice it was cut from
				out = append(out, a.sliceElements(x.X, d.c, depth+1)...)
			}
		}
	}
	for i := range out {
		out[i].cond = true
	}
	return out
}

func resultNote(index int) []string {
	if index == 0 {
		return nil
	}
	return []string{fmt.Sprintf("result %d", index)}
}

// withError: a return whose value at index is nil or zero and whose error is not nil: callers check the error before
// they use the value (a convention of the code read, not verified per call), so the zero value is not one it carries.
func withError(r *ssa.Return, index int) bool {
	n := len(r.Results)
	if n < 2 || index == n-1 || types.TypeString(r.Results[n-1].Type(), nil) != "error" {
		return false
	}
	if k, ok := r.Results[n-1].(*ssa.Const); ok && k.Value == nil {
		return false
	}
	k, ok := r.Results[index].(*ssa.Const)
	if !ok {
		return false
	}
	if k.Value == nil {
		return true
	}
	switch k.Value.Kind() {
	case constant.Int, constant.Float:
		return constant.Sign(k.Value) == 0
	case constant.String:
		return constant.StringVal(k.Value) == ""
	}
	return false
}

// lookupHint: for a call passing a pointer to a struct literal (store.FindUser{ID: &id}), the values of its fields.
func (a *analysis) lookupHint(call *ssa.Call, c ctx, depth int) map[string][]def {
	var hint map[string][]def
	for _, arg := range call.Common().Args {
		al, ok := arg.(*ssa.Alloc)
		if !ok || structOf(al.Type()) == nil {
			continue
		}
		st := structOf(al.Type())
		for _, r := range *al.Referrers() {
			fa, ok := r.(*ssa.FieldAddr)
			if !ok || fa.X != al {
				continue
			}
			for _, s := range *fa.Referrers() {
				if store, ok := s.(*ssa.Store); ok && store.Addr == fa {
					if hint == nil {
						hint = map[string][]def{}
					}
					name := st.Field(fa.Field).Name()
					// a pointer field (ID *int32 set to &id): the value pointed to.
					val := store.Val
					var ds []def
					if _, isPtr := types.Unalias(val.Type()).Underlying().(*types.Pointer); isPtr {
						ds = a.load(val, nil, c, depth+1)
					} else {
						ds = a.resolve(val, c, depth+1)
					}
					hint[name] = append(hint[name], a.pruneExcluded(ds, val, call)...)
				}
			}
		}
	}
	return hint
}

// pruneExcluded drops constant values a local cannot hold at the call: a comparison of the local with that constant
// dominates the call, and the outcome on which they are equal does not reach it (if id == 0 { return }).
func (a *analysis) pruneExcluded(ds []def, ptr ssa.Value, call *ssa.Call) []def {
	al, ok := ptr.(*ssa.Alloc)
	if !ok {
		return ds
	}
	fn := call.Parent()
	excluded := map[string]string{}
	for _, b := range fn.Blocks {
		if len(b.Instrs) == 0 || b == call.Block() || !b.Dominates(call.Block()) {
			continue
		}
		iff, ok := b.Instrs[len(b.Instrs)-1].(*ssa.If)
		if !ok {
			continue
		}
		bin, ok := iff.Cond.(*ssa.BinOp)
		if !ok || (bin.Op != token.EQL && bin.Op != token.NEQ) {
			continue
		}
		var k *ssa.Const
		var other ssa.Value
		if kk, ok := bin.Y.(*ssa.Const); ok {
			k, other = kk, bin.X
		} else if kk, ok := bin.X.(*ssa.Const); ok {
			k, other = kk, bin.Y
		}
		if k == nil || k.Value == nil {
			continue
		}
		// the compared value is the local's value: a load of it, or the value stored into it
		same := false
		if u, ok := other.(*ssa.UnOp); ok && u.Op == token.MUL && u.X == al {
			same = true
		}
		for _, r := range *al.Referrers() {
			if st, ok := r.(*ssa.Store); ok && st.Addr == al && st.Val == other {
				same = true
			}
		}
		if !same {
			continue
		}
		eqBranch := b.Succs[0]
		if bin.Op == token.NEQ {
			eqBranch = b.Succs[1]
		}
		if !reaches(eqBranch, call.Block()) {
			excluded[k.Value.ExactString()] = a.pos(condPosOf(iff))
		}
	}
	if len(excluded) == 0 {
		return ds
	}
	var out []def
	for _, d := range ds {
		if k, ok := d.v.(*ssa.Const); ok && k.Value != nil {
			if _, gone := excluded[k.Value.ExactString()]; gone {
				continue
			}
		}
		out = append(out, d)
	}
	return out
}

func condPosOf(i *ssa.If) token.Pos {
	if p := i.Cond.Pos(); p.IsValid() {
		return p
	}
	return i.Pos()
}

// target: an object in memory and a field path within it.
type target struct {
	obj    ssa.Value // *ssa.Alloc, *ssa.Global, an entry parameter, or a call result (unknown object)
	c      ctx
	path   []string
	hint   map[string][]def
	hintAt int // the path length at which the hinted value (the call's result) was reached
	thru   []string
	cond   bool
	field  []string
}

// targets: the objects a pointer value can point to.
func (a *analysis) targets(p ssa.Value, c ctx, depth int) []target {
	var out []target
	for _, d := range a.resolve(p, c, depth+1) {
		if k, ok := d.v.(*ssa.Const); ok && k.Value == nil {
			continue // a nil pointer: nothing is loaded through it (the load would panic)
		}
		switch x := d.v.(type) {
		case *ssa.Alloc, *ssa.Global, *ssa.Parameter, *ssa.Call, *ssa.Extract:
			out = append(out, target{obj: x, c: d.c, path: d.field, hint: d.hint, hintAt: len(d.field), thru: d.through, cond: d.cond})
		case *ssa.FieldAddr:
			st := structOf(x.X.Type())
			for _, t := range a.targets(x.X, d.c, depth+1) {
				t.path = append(append([]string{}, t.path...), st.Field(x.Field).Name())
				t.thru = append(d.through, t.thru...)
				t.cond = t.cond || d.cond
				out = append(out, t)
			}
		case *ssa.IndexAddr:
			for _, t := range a.targets(x.X, d.c, depth+1) {
				t.path = append(append([]string{}, t.path...), "[]")
				out = append(out, t)
			}
		default:
			out = append(out, target{obj: d.v, c: d.c, path: d.field, hint: d.hint, hintAt: len(d.field), thru: d.through, cond: d.cond})
		}
	}
	return out
}

// load: the values stored at *p (plus a field path below it).
func (a *analysis) load(p ssa.Value, below []string, c ctx, depth int) []def {
	var out []def
	for _, t := range a.targets(p, c, depth+1) {
		path := append(append([]string{}, t.path...), below...)
		ds := a.storedAt(t, path, depth)
		for i := range ds {
			ds[i].through = append(append([]string{}, t.thru...), ds[i].through...)
			ds[i].cond = ds[i].cond || t.cond
		}
		out = append(out, ds...)
	}
	return dedupe(out)
}

func (a *analysis) storedAt(t target, path []string, depth int) []def {
	// A row found by a lookup struct (Find{ID: v}) has that field equal to v: the store layer's convention, inferred.
	if t.hint != nil && len(path) == t.hintAt+1 {
		f := path[len(path)-1]
		if hs, ok := t.hint[f]; ok && len(hs) > 0 {
			return note(append([]def{}, hs...), fmt.Sprintf("row looked up with %s = this value (lookup-field convention, inferred)", f))
		}
	}
	switch o := t.obj.(type) {
	case *ssa.Alloc:
		var out []def
		fn := o.Parent()
		oc, ok := t.c.prefixFor(fn)
		if !ok {
			oc = t.c
		}
		if len(path) == 0 {
			for _, r := range *o.Referrers() {
				if s, ok := r.(*ssa.Store); ok && s.Addr == o {
					out = append(out, a.resolve(s.Val, oc, depth+1)...)
				}
			}
		} else if len(path) == 1 {
			// stores to this allocation's field in its own function
			for _, r := range *o.Referrers() {
				fa, ok := r.(*ssa.FieldAddr)
				if !ok || structOf(o.Type()) == nil || structOf(o.Type()).Field(fa.Field).Name() != path[0] {
					continue
				}
				for _, s := range *fa.Referrers() {
					if st, ok := s.(*ssa.Store); ok && st.Addr == fa {
						out = append(out, a.resolve(st.Val, oc, depth+1)...)
					}
				}
			}
			// stores to the same field of the same struct type in functions on the call string: may also set it
			if st := structOf(o.Type()); st != nil {
				k := types.TypeString(deref(o.Type()), nil) + "#" + path[0]
				for _, s := range a.fieldStore[k] {
					if s.Parent() == fn {
						continue
					}
					if sc, on := t.c.prefixFor(s.Parent()); on {
						for _, d := range a.resolve(s.Val, sc, depth+1) {
							d.cond = true
							d.through = append([]string{"may also be set at " + a.pos(s.Pos())}, d.through...)
							out = append(out, d)
						}
					}
				}
			}
		} else {
			// a deeper path: the pointer stored in the first field, then the rest below it
			for _, d := range a.storedAt(target{obj: o, c: t.c}, path[:1], depth+1) {
				if _, isPtr := types.Unalias(d.v.Type()).Underlying().(*types.Pointer); isPtr {
					out = append(out, a.load(d.v, path[1:], d.c, depth+1)...)
				} else {
					d.field = append(append([]string{}, d.field...), path[1:]...)
					out = append(out, d)
				}
			}
		}
		out = append(out, a.scanned(o, path, t.c, depth)...)
		if len(out) == 0 {
			if o.Heap || len(path) > 0 {
				// an object whose field no store in the code read sets: not established (set through reflection, a decoder,
				// a helper not followed, or never set)
				return []def{{v: o, c: t.c, field: path, through: []string{"no store to it found"}, cond: true}}
			}
			return []def{{v: o, c: t.c, field: path, through: []string{"never stored: the zero value"}}}
		}
		return out
	default:
		return []def{{v: t.obj, c: t.c, field: path, hint: t.hint}}
	}
}

// scanned: the database reads that write into the object's field (rows.Scan(&x.F)).
func (a *analysis) scanned(o *ssa.Alloc, path []string, c ctx, depth int) []def {
	if a.scanIndex == nil {
		a.scanIndex = map[ssa.Value][]scanHit{}
		for _, s := range a.scans {
			dests := scanDests(s)
			if dests == nil && len(s.Common().Args) > 1 {
				// a destination slice built before the call: its elements, in no established column order
				a.begin()
				for _, d := range a.sliceElements(s.Common().Args[1], nil, 0) {
					v := d.v
					if mi, ok := v.(*ssa.MakeInterface); ok {
						v = mi.X
					}
					dests = append(dests, v)
				}
			}
			for i, arg := range dests {
				switch x := arg.(type) {
				case *ssa.Alloc:
					a.scanIndex[x] = append(a.scanIndex[x], scanHit{s, i, ""})
				case *ssa.FieldAddr:
					st := structOf(x.X.Type())
					if st == nil {
						continue
					}
					// the object the field belongs to, within the scanning function
					saved := a.budget
					a.budget = 200
					for _, t := range a.targets(x.X, nil, 0) {
						if len(t.path) == 0 {
							a.scanIndex[t.obj] = append(a.scanIndex[t.obj], scanHit{s, i, st.Field(x.Field).Name()})
						}
					}
					a.budget = saved
				}
			}
		}
	}
	var out []def
	for _, h := range a.scanIndex[o] {
		if (h.field == "" && len(path) != 0) || (h.field != "" && (len(path) != 1 || path[0] != h.field)) {
			continue
		}
		sc, ok := c.prefixFor(h.call.Parent())
		if !ok {
			sc = nil
		}
		q := a.queryOf(h.call.Common().Args[0], sc, depth)
		out = append(out, def{v: h.call, c: sc, field: []string{fmt.Sprint(h.index)}, through: []string{fmt.Sprintf("scanned at %s, column %d of the query at %s", a.pos(h.call.Pos()), h.index+1, q.at)}, hint: map[string][]def{"__query": q.args}})
	}
	return out
}

// scanDests: the destinations of a Scan call, unpacked from its variadic slice, interface conversions removed.
func scanDests(s *ssa.Call) []ssa.Value {
	args := s.Common().Args
	if len(args) < 2 {
		return nil
	}
	sl, ok := args[1].(*ssa.Slice)
	if !ok {
		return nil
	}
	al, ok := sl.X.(*ssa.Alloc)
	if !ok {
		return nil
	}
	if _, isArr := deref(al.Type()).Underlying().(*types.Array); !isArr {
		return nil
	}
	byIdx := map[int64]ssa.Value{}
	n := int64(-1)
	for _, r := range *al.Referrers() {
		ia, ok := r.(*ssa.IndexAddr)
		if !ok {
			continue
		}
		k, ok := ia.Index.(*ssa.Const)
		if !ok || k.Value == nil {
			continue
		}
		idx, _ := constant.Int64Val(k.Value)
		for _, u := range *ia.Referrers() {
			if st, ok := u.(*ssa.Store); ok && st.Addr == ia {
				v := st.Val
				for {
					if mi, ok := v.(*ssa.MakeInterface); ok {
						v = mi.X
						continue
					}
					break
				}
				byIdx[idx] = v
				if idx > n {
					n = idx
				}
			}
		}
	}
	out := make([]ssa.Value, n+1)
	for i := int64(0); i <= n; i++ {
		out[i] = byIdx[i]
	}
	return out
}

type query struct {
	at   string
	args []def
}

// queryOf: the QueryRow/Query call a row or rows value comes from, and its arguments.
func (a *analysis) queryOf(v ssa.Value, c ctx, depth int) query {
	for _, d := range a.resolve(v, c, depth+1) {
		call, ok := d.v.(*ssa.Call)
		if !ok {
			continue
		}
		cc := call.Common()
		name := cc.Method
		if name == nil && cc.StaticCallee() != nil {
			if m := cc.StaticCallee().Object(); m != nil {
				if f, ok := m.(*types.Func); ok {
					name = f
				}
			}
		}
		if name == nil || !strings.HasPrefix(name.Name(), "Query") {
			continue
		}
		var args []def
		argStart := 1
		if strings.HasSuffix(name.Name(), "Context") {
			argStart = 2
		}
		if !cc.IsInvoke() {
			argStart++ // a static method call's arguments begin with the receiver
		}
		if len(cc.Args) > argStart {
			for _, x := range cc.Args[argStart:] {
				args = append(args, a.spreadDefs(x, d.c, depth)...)
			}
		}
		return query{at: a.pos(call.Pos()), args: args}
	}
	return query{at: "unresolved"}
}

// spreadDefs: the values in a variadic argument slice (args...), built in place or by append.
func (a *analysis) spreadDefs(v ssa.Value, c ctx, depth int) []def {
	k := fmt.Sprintf("spread|%p|%s", v, c.key())
	if a.stack[k] || depth > maxResolve {
		return nil // an append loop: the slice's earlier elements are already being collected
	}
	a.stack[k] = true
	defer delete(a.stack, k)
	var out []def
	for _, d := range a.resolve(v, c, depth+1) {
		switch x := d.v.(type) {
		case *ssa.Slice:
			if _, ok := x.X.(*ssa.Alloc); ok {
				out = append(out, a.elements(x.X, d.c, depth)...)
			} else {
				out = append(out, a.sliceElements(x.X, d.c, depth+1)...)
			}
		case *ssa.MakeSlice:
			if k, ok := x.Len.(*ssa.Const); ok && k.Value != nil && constant.Sign(k.Value) == 0 {
				continue // make([]T, 0, n): no elements of its own; what is appended to it is collected above
			}
			out = append(out, d)
		case *ssa.Const:
			if k := x; k.Value == nil {
				continue // a nil slice: no elements
			}
			out = append(out, d)
		case *ssa.Call:
			if b, ok := x.Call.Value.(*ssa.Builtin); ok && b.Name() == "append" {
				out = append(out, a.spreadDefs(x.Call.Args[0], d.c, depth+1)...)
				for _, e := range x.Call.Args[1:] {
					out = append(out, a.spreadDefs(e, d.c, depth+1)...)
				}
				continue
			}
			out = append(out, d)
		default:
			out = append(out, d)
		}
	}
	return out
}

// elements: the values stored into an array allocation's elements (the backing array of a literal or variadic call).
func (a *analysis) elements(arr ssa.Value, c ctx, depth int) []def {
	al, ok := arr.(*ssa.Alloc)
	if !ok {
		return a.resolve(arr, c, depth+1)
	}
	type el struct {
		i int64
		d []def
	}
	var els []el
	for _, r := range *al.Referrers() {
		ia, ok := r.(*ssa.IndexAddr)
		if !ok {
			continue
		}
		idx := int64(-1)
		if k, ok := ia.Index.(*ssa.Const); ok && k.Value != nil {
			idx, _ = constant.Int64Val(k.Value)
		}
		for _, s := range *ia.Referrers() {
			if st, ok := s.(*ssa.Store); ok && st.Addr == ia {
				els = append(els, el{idx, a.resolve(st.Val, c, depth+1)})
			}
		}
	}
	sort.Slice(els, func(i, j int) bool { return els[i].i < els[j].i })
	var out []def
	for _, e := range els {
		out = append(out, e.d...)
	}
	return out
}

func (a *analysis) short(f *ssa.Function) string {
	return strings.TrimPrefix(a.id(f), "function:")
}

// keyName: a context key's name, from the global or constant passed to WithValue/Value.
func (a *analysis) keyName(v ssa.Value) string {
	switch x := v.(type) {
	case *ssa.MakeInterface:
		return a.keyName(x.X)
	case *ssa.UnOp:
		if g, ok := x.X.(*ssa.Global); ok {
			return g.Pkg.Pkg.Path() + "." + g.Name()
		}
	case *ssa.Global:
		return x.Pkg.Pkg.Path() + "." + x.Name()
	case *ssa.Const:
		if x.Value == nil {
			return types.TypeString(x.Type(), nil) + "{}"
		}
		// a typed constant (iota keys): its declared name, found by type and value in its package
		if n, ok := types.Unalias(x.Type()).(*types.Named); ok && n.Obj().Pkg() != nil {
			scope := n.Obj().Pkg().Scope()
			for _, name := range scope.Names() {
				if c, ok := scope.Lookup(name).(*types.Const); ok && types.Identical(c.Type(), x.Type()) && constant.Compare(c.Val(), token.EQL, x.Value) {
					return n.Obj().Pkg().Path() + "." + name
				}
			}
		}
		return types.TypeString(x.Type(), nil) + "(" + x.Value.ExactString() + ")"
	}
	return "?"
}

var principalName = regexp.MustCompile(`(?i)(user|principal|subject|actor|claims|account)`)

// ---- origins ------------------------------------------------------------------------------------------------------------

func (a *analysis) origins(v ssa.Value, c ctx) []Origin {
	k := fmt.Sprintf("%p|%s", v, c.key())
	if o, ok := a.cache[k]; ok {
		return o
	}
	a.begin()
	o := settle(a.classify(a.resolve(v, c, 0)))
	a.cache[k] = o
	return o
}

// settle bounds each origin's trail and, when every alternative is the same value, marks it as the only value it can be.
func settle(o []Origin) []Origin {
	o = capThrough(o)
	same := len(o) > 0
	for _, x := range o {
		same = same && x.Kind == o[0].Kind && x.Detail == o[0].Detail
	}
	if same {
		for i := range o {
			o[i].Conditional = false // every alternative is the same value: the only value it can be
		}
	}
	return o
}

// capThrough keeps the first three and last five steps of a long chain, noting how many were left out.
func capThrough(os []Origin) []Origin {
	for i := range os {
		if t := os[i].Through; len(t) > 8 {
			os[i].Through = append(append(append([]string{}, t[:3]...), fmt.Sprintf("… %d steps …", len(t)-8)), t[len(t)-5:]...)
		}
		os[i].Key = capThrough(os[i].Key)
	}
	return os
}

func (a *analysis) classify(ds []def) []Origin {
	a.cdepth++
	defer func() { a.cdepth-- }()
	if a.cdepth > 12 {
		return []Origin{{Kind: "unresolved", Detail: "expression nested too deeply to follow"}}
	}
	var out []Origin
	seen := map[string]bool{}
	for _, d := range ds {
		for _, o := range a.classifyOne(d) {
			k := o.Kind + "|" + o.Detail + "|" + o.At + "|" + fmt.Sprint(o.Conditional)
			if !seen[k] {
				seen[k] = true
				out = append(out, o)
			}
		}
	}
	return out
}

var generated = regexp.MustCompile(`^(github\.com/lithammer/shortuuid(/v\d+)?\.New|github\.com/google/uuid\.(New|NewString|NewRandom)|time\.Now|math/rand(/v2)?\.|crypto/rand\.)`)
var pure = regexp.MustCompile(`^(strings|strconv|fmt|unicode|bytes|path|path/filepath|sort|slices|maps|errors|github\.com/pkg/errors|math)\.`)

func (a *analysis) classifyOne(d def) []Origin {
	o := Origin{Through: d.through, Conditional: d.cond}
	field := strings.Join(d.field, ".")
	switch x := d.v.(type) {
	case *ssa.Const:
		o.Kind = "constant"
		if x.Value == nil {
			o.Detail = "nil"
		} else {
			o.Detail = x.Value.ExactString()
		}
	case *ssa.Parameter:
		fn := x.Parent()
		if len(d.c) == 1 && d.c[0].fn == fn || len(d.c) == 0 {
			t := types.TypeString(x.Type(), nil)
			switch {
			case t == "context.Context":
				o.Kind = "context"
				o.Detail = "the request context"
			case fn.Signature.Recv() != nil && fn.Params[0] == x:
				o.Kind = "service"
				o.Detail = strings.TrimPrefix(join(x.Name(), field), ".")
			default:
				o.Kind = "input"
				o.Detail = join(x.Name(), field)
			}
			if len(d.c) == 0 {
				o.Through = append(o.Through, "callers of "+a.short(fn)+" not followed")
				if o.Kind == "input" {
					o.Kind = "unresolved"
					o.Detail = "parameter " + join(x.Name(), field) + " of " + a.short(fn)
				}
			}
			o.At = a.pos(fn.Pos())
		} else {
			o.Kind = "unresolved"
			o.Detail = "parameter " + x.Name() + " of " + a.short(fn)
		}
	case *ssa.Call:
		cc := x.Common()
		if cc.IsInvoke() && cc.Method.Name() == "Value" && types.TypeString(cc.Value.Type(), nil) == "context.Context" {
			key := a.keyName(cc.Args[0])
			o.At = a.pos(x.Pos())
			if sets := a.withValue[key]; len(sets) > 0 && principalName.MatchString(key[strings.LastIndex(key, ".")+1:]) {
				o.Kind = "principal"
				o.Detail = "context value " + key
				p := a.principals[key]
				if p == nil {
					p = &Principal{SetAt: sets, Basis: "read with ctx.Value and set with context.WithValue in this module; the key's name names a user"}
					a.principals[key] = p
				}
				p.ReadIn = appendUnique(p.ReadIn, a.pos(x.Pos()))
			} else {
				o.Kind = "context"
				o.Detail = "context value " + key
			}
			return []Origin{o}
		}
		if q, ok := d.hint["__query"]; ok {
			o.Kind = "database"
			o.Detail = "read from the database"
			o.At = a.pos(x.Pos())
			o.Key = a.classify(q)
			return []Origin{o}
		}
		fns, kind := a.callees(x)
		name := ""
		if len(fns) == 1 {
			name = qualified(fns[0])
		}
		if kind == "external" {
			o.At = a.pos(x.Pos())
			bare := strings.TrimPrefix(strings.SplitN(name, ")", 2)[len(strings.SplitN(name, ")", 2))-1], ".")
			if strings.HasPrefix(name, "(") {
				bare = strings.TrimPrefix(name, "(*")
				bare = strings.TrimPrefix(bare, "(")
				bare = strings.Replace(bare, ").", ".", 1)
			}
			switch {
			case generated.MatchString(bare):
				o.Kind = "generated"
				o.Detail = name
			case pure.MatchString(bare):
				// derived from its arguments
				var args []def
				for _, arg := range cc.Args {
					args = append(args, a.resolve(arg, d.c, 1)...)
				}
				out := a.classify(args)
				var vary []Origin
				for _, x := range out {
					if x.Kind != "constant" {
						vary = append(vary, x)
					}
				}
				if len(vary) > 0 {
					out = vary // the constant arguments (a separator, a base) parameterize the call; they are not its source
				}
				for i := range out {
					out[i].Through = append(append([]string{}, o.Through...), append([]string{"through " + name}, out[i].Through...)...)
					out[i].Conditional = out[i].Conditional || o.Conditional
				}
				if len(out) == 0 {
					o.Kind = "constant"
					o.Detail = name + "()"
					return []Origin{o}
				}
				return out
			default:
				o.Kind = "unresolved"
				o.Detail = "result of " + name + suffix(field)
			}
		} else if b, ok := cc.Value.(*ssa.Builtin); ok {
			o.Kind = "derived"
			o.Detail = "builtin " + b.Name()
			o.At = a.pos(x.Pos())
		} else {
			o.Kind = "unresolved"
			o.Detail = "result of a call with no resolved target" + suffix(field)
			o.At = a.pos(x.Pos())
		}
	case *ssa.Extract:
		o.Kind = "unresolved"
		o.Detail = "tuple element" + suffix(field)
		o.At = a.pos(x.Pos())
	case *ssa.Alloc:
		o.At = a.pos(x.Pos())
		if len(d.through) > 0 && d.through[len(d.through)-1] == "no store to it found" {
			o.Kind = "unresolved"
			o.Detail = "no store found" + suffix(field)
		} else {
			o.Kind = "constant"
			o.Detail = "zero value" + suffix(field)
		}
	case *ssa.Global:
		o.Kind = "global"
		o.Detail = x.Pkg.Pkg.Path() + "." + x.Name() + suffix(field)
	case *ssa.Function:
		o.Kind = "function"
		o.Detail = a.short(x)
	case *ssa.MakeClosure:
		o.Kind = "function"
		o.Detail = "closure " + a.short(x.Fn.(*ssa.Function))
	case *ssa.BinOp:
		xs := a.classify(a.resolve(x.X, d.c, 1))
		ys := a.classify(a.resolve(x.Y, d.c, 1))
		out := append(xs, ys...)
		for i := range out {
			out[i].Through = append(append([]string{}, o.Through...), append([]string{"operand of " + x.Op.String()}, out[i].Through...)...)
		}
		return out
	case *ssa.UnOp:
		out := a.classify(a.resolve(x.X, d.c, 1))
		return out
	case *ssa.MakeSlice, *ssa.MakeMap, *ssa.MakeChan, *ssa.Slice:
		o.Kind = "derived"
		o.Detail = "built in place"
		o.At = a.pos(x.Pos())
	case *ssa.Lookup, *ssa.Index:
		o.Kind = "unresolved"
		o.Detail = "element of a map, slice or array"
		o.At = a.pos(x.Pos())
	default:
		o.Kind = "unresolved"
		o.Detail = fmt.Sprintf("%T", d.v)
		if v, ok := d.v.(ssa.Value); ok {
			o.At = a.pos(v.Pos())
		}
	}
	// a field read from a database row: the scan
	if s, ok := d.v.(*ssa.Call); ok && d.hint != nil {
		if q, ok := d.hint["__query"]; ok {
			o.Kind = "database"
			o.At = a.pos(s.Pos())
			o.Key = a.classify(q)
		}
	}
	return []Origin{o}
}

func join(a, b string) string {
	if b == "" {
		return a
	}
	return a + "." + b
}

func suffix(f string) string {
	if f == "" {
		return ""
	}
	return " ." + f
}

func appendUnique(xs []string, s string) []string {
	for _, x := range xs {
		if x == s {
			return xs
		}
	}
	return append(xs, s)
}
