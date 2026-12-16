package main

import (
	"fmt"
	"go/constant"
	"go/token"
	"go/types"
	"regexp"
	"sort"
	"strings"

	"golang.org/x/tools/go/ssa"
)

var sqlMethods = map[string]bool{"ExecContext": true, "QueryContext": true, "QueryRowContext": true, "Exec": true, "Query": true, "QueryRow": true}

type explorer struct {
	a       *analysis
	entry   *Entry
	edges   map[string]bool
	visited map[string]int
	chans   map[*ssa.Global]bool
}

func (a *analysis) explore(f *ssa.Function) *Entry {
	e := &Entry{Function: a.id(f), At: a.pos(f.Pos()), Effects: []*Effect{}, Calls: []CallEdge{}}
	x := &explorer{a: a, entry: e, edges: map[string]bool{}, visited: map[string]int{}, chans: map[*ssa.Global]bool{}}
	x.visit(f, ctx{{fn: f}}, []Step{{Function: a.id(f)}}, nil)
	sort.SliceStable(e.Effects, func(i, j int) bool { return e.Effects[i].At < e.Effects[j].At })
	sort.SliceStable(e.Calls, func(i, j int) bool {
		if e.Calls[i].From != e.Calls[j].From {
			return e.Calls[i].From < e.Calls[j].From
		}
		return e.Calls[i].At < e.Calls[j].At
	})
	return e
}

// visit explores fn on call string c. A function is explored again on a different call string (its parameters differ),
// up to a bound per function, so values are traced per path.
func (x *explorer) visit(fn *ssa.Function, c ctx, path []Step, async *AsyncContext) {
	a := x.a
	for _, f := range c[:len(c)-1] {
		if f.fn == fn {
			return // recursion
		}
	}
	if len(c) > a.maxDepth {
		x.entry.Truncated = appendUnique(x.entry.Truncated, a.id(fn))
		return
	}
	if x.visited[a.id(fn)] >= 3 {
		x.entry.Truncated = appendUnique(x.entry.Truncated, a.id(fn)+" (explored on 3 call strings already)")
		return
	}
	x.visited[a.id(fn)]++
	live := x.liveBlocks(fn, c)
	for _, b := range fn.Blocks {
		if !live[b] {
			continue
		}
		for _, ins := range b.Instrs {
			switch i := ins.(type) {
			case ssa.CallInstruction:
				x.call(i, fn, c, path, async)
			case *ssa.Send:
				x.send(i, i.Chan, fn, c, path, async, false)
			case *ssa.Select:
				for _, st := range i.States {
					if st.Dir == types.SendOnly {
						x.send(i, st.Chan, fn, c, path, async, !i.Blocking)
					}
				}
			}
		}
	}
}

// liveBlocks: the blocks of fn that can run on call string c. A branch on whether a pointer, map, slice, function or
// interface is nil is decided only when every value the operand resolves to on this call string is an address, a made
// value or a nil constant; then the other successor is not followed from that branch, and the decision is recorded.
// Anything unresolved, loaded from an object no store sets, or mixed leaves both successors live.
func (x *explorer) liveBlocks(fn *ssa.Function, c ctx) map[*ssa.BasicBlock]bool {
	a := x.a
	live := map[*ssa.BasicBlock]bool{}
	if len(fn.Blocks) == 0 {
		return live
	}
	work := []*ssa.BasicBlock{fn.Blocks[0]}
	live[fn.Blocks[0]] = true
	for len(work) > 0 {
		b := work[len(work)-1]
		work = work[:len(work)-1]
		succs := b.Succs
		if i, ok := b.Instrs[len(b.Instrs)-1].(*ssa.If); ok && len(succs) == 2 {
			if outcome, decided := a.nilBranch(i, c); decided && a.decideNil {
				if outcome {
					succs = succs[:1]
				} else {
					succs = succs[1:]
				}
				x.entry.Pruned = appendPruned(x.entry.Pruned, Pruned{At: a.pos(condPos(i)), Function: a.id(fn), Condition: a.line(condPos(i)), Always: outcome})
			}
		}
		for _, s := range succs {
			if !live[s] {
				live[s] = true
				work = append(work, s)
			}
		}
	}
	return live
}

// nilBranch decides an if on x == nil or x != nil when every value x can be on this call string is nil, or none is.
func (a *analysis) nilBranch(i *ssa.If, c ctx) (outcome, decided bool) {
	bin, ok := i.Cond.(*ssa.BinOp)
	if !ok || (bin.Op != token.EQL && bin.Op != token.NEQ) {
		return false, false
	}
	isNil := func(v ssa.Value) bool { k, ok := v.(*ssa.Const); return ok && k.IsNil() }
	var operand ssa.Value
	switch {
	case isNil(bin.Y):
		operand = bin.X
	case isNil(bin.X):
		operand = bin.Y
	default:
		return false, false
	}
	// A field set through a pointer somewhere in the module (p.F = v in a function the object was passed to) may change
	// after the stores this call string shows: the branch stays undecided unless every such store sets an address.
	if u, ok := operand.(*ssa.UnOp); ok && u.Op == token.MUL {
		if fa, ok := u.X.(*ssa.FieldAddr); ok {
			for _, st := range a.fieldStore[fieldKey(fa)] {
				if _, fresh := st.Addr.(*ssa.FieldAddr).X.(*ssa.Alloc); fresh {
					continue
				}
				switch st.Val.(type) {
				case *ssa.FieldAddr, *ssa.IndexAddr, *ssa.Alloc, *ssa.MakeClosure, *ssa.Function, *ssa.MakeMap, *ssa.MakeChan, *ssa.MakeSlice, *ssa.MakeInterface:
				default:
					return false, false
				}
			}
		}
	}
	// A field keeps its zero value unless a store sets it. Only an object whose field every store sets where the object
	// is made (a composite literal, &T{F: v}) has no nil alternative the memory model could miss; a store under a
	// condition, in another function or through a nested path leaves the branch undecided.
	if u, ok := operand.(*ssa.UnOp); ok && u.Op == token.MUL {
		if fa, ok := u.X.(*ssa.FieldAddr); ok {
			a.begin()
			ts := a.targets(fa.X, c, 0)
			if len(ts) == 0 {
				return false, false
			}
			for _, t := range ts {
				al, ok := t.obj.(*ssa.Alloc)
				if !ok || len(t.path) > 0 {
					return false, false
				}
				stores := 0
				for _, r := range *al.Referrers() {
					f, ok := r.(*ssa.FieldAddr)
					if !ok || f.Field != fa.Field {
						continue
					}
					for _, rr := range *f.Referrers() {
						if st, ok := rr.(*ssa.Store); ok && st.Addr == f {
							if st.Block() != al.Block() {
								return false, false
							}
							stores++
						}
					}
				}
				if stores == 0 {
					return false, false
				}
			}
		}
	}
	a.begin()
	a.allReturns = true // a callee's returns paired with an error can be what reaches this comparison
	defs := a.resolve(operand, c, 0)
	a.allReturns = false
	if len(defs) == 0 {
		return false, false
	}
	nils, nonNils := 0, 0
	for _, d := range defs {
		if len(d.field) > 0 || len(d.through) > 0 && strings.Contains(strings.Join(d.through, "|"), "exhausted") {
			return false, false
		}
		switch v := d.v.(type) {
		case *ssa.Const:
			if !v.IsNil() {
				return false, false
			}
			nils++
		case *ssa.FieldAddr, *ssa.IndexAddr, *ssa.MakeClosure, *ssa.Function, *ssa.MakeMap, *ssa.MakeChan, *ssa.MakeSlice, *ssa.MakeInterface:
			nonNils++
		case *ssa.Alloc:
			// the address of a variable (&x) is never nil; an Alloc standing for a variable's content no store sets is not
			// established (a global standing for its content is never decided either)
			if n := len(d.through); n > 0 && (d.through[n-1] == "no store to it found" || strings.HasPrefix(d.through[n-1], "never stored")) {
				return false, false
			}
			nonNils++
		default:
			return false, false
		}
	}
	if nils > 0 && nonNils > 0 {
		return false, false
	}
	return (nils > 0) == (bin.Op == token.EQL), true
}

func appendPruned(xs []Pruned, p Pruned) []Pruned {
	for _, x := range xs {
		if x == p {
			return xs
		}
	}
	return append(xs, p)
}

func (x *explorer) call(site ssa.CallInstruction, fn *ssa.Function, c ctx, path []Step, async *AsyncContext) {
	a := x.a
	cc := site.Common()
	fns, kind := a.callees(site)
	if kind == "dynamic" && len(fns) > 1 {
		fns, kind = a.boundCallees(cc, fns, c)
	}
	at := a.pos(site.Pos())
	_, isGo := site.(*ssa.Go)
	callee := "?"
	var cands []string
	for _, f := range fns {
		cands = append(cands, a.id(f))
	}
	if kind == "external" {
		callee = qualified(fns[0])
	} else if len(fns) == 1 {
		callee = a.id(fns[0])
	} else if cc.IsInvoke() {
		callee = types.TypeString(cc.Value.Type(), nil) + "." + cc.Method.Name()
	} else if b, ok := cc.Value.(*ssa.Builtin); ok {
		callee = "builtin " + b.Name()
		kind = "builtin"
	}
	if kind == "builtin" {
		return
	}
	edge := CallEdge{From: a.id(fn), At: at, Callee: callee, Dispatch: kind, Async: isGo || async != nil}
	if len(fns) > 1 {
		edge.Candidates = cands
	}
	if kind == "external" || kind == "unresolved" {
		edge.Class = classOf(callee, kind)
		if kind == "unresolved" && cc.IsInvoke() {
			edge.Class = a.invokeClass(cc, callee)
		}
		a.unresolved[at+"|"+callee] = edge
	}
	k := edge.From + "|" + at + "|" + callee
	if !x.edges[k] {
		x.edges[k] = true
		x.entry.Calls = append(x.entry.Calls, edge)
	}

	// effects at this call
	if eff := x.sink(site, fns, kind, fn, c, path, async); eff != nil {
		x.entry.Effects = append(x.entry.Effects, eff)
	}
	step := Step{Function: a.id(fn), At: at, Dispatch: kind, Async: isGo}
	if len(fns) > 1 {
		step.Candidates = len(fns)
	}
	if isGo {
		ac := &AsyncContext{Via: "goroutine", At: at}
		x.entry.Effects = append(x.entry.Effects, &Effect{Kind: "goroutine", At: at, Function: a.id(fn), Method: "go", Target: callee, Path: append(clone(path), step), Guards: x.guards(site, c), Async: async, Description: "starts a goroutine; its work runs concurrently with, and may outlive, the request"})
		async = ac
	}
	if kind == "external" {
		// a function value passed to an external call (a callback, sync.Once.Do, errgroup.Go) may run: follow it
		for _, arg := range cc.Args {
			for _, cb := range callbackFns(arg) {
				if a.mine(cb) {
					st := step
					st.Dispatch = "callback via " + callee
					cbAsync := async
					if asyncCallback.MatchString(callee) {
						cbAsync = &AsyncContext{Via: "goroutine (" + callee + ")", At: at}
						st.Async = true
					}
					x.visit(cb, c.push(cb, site), append(clone(path), st, Step{Function: a.id(cb)}), cbAsync)
				}
			}
		}
		return
	}
	for _, f := range fns {
		if a.mine(f) {
			// replace the last step's call location
			p := clone(path)
			p[len(p)-1] = step
			x.visit(f, c.push(f, site), append(p, Step{Function: a.id(f)}), async)
		}
	}
}

// boundCallees narrows a call of a function value to the functions that value can be on this call string: a callback
// parameter resolves through the callers on the string to the closures they pass. The call graph alone is not
// context-sensitive: every closure ever passed to the parameter is a candidate. Only when every value it resolves to is
// a function of the call graph's candidates is the list narrowed; anything unresolved keeps every candidate.
func (a *analysis) boundCallees(cc *ssa.CallCommon, fns []*ssa.Function, c ctx) ([]*ssa.Function, string) {
	a.begin()
	cand := map[*ssa.Function]bool{}
	for _, f := range fns {
		cand[f] = true
	}
	bound := map[*ssa.Function]bool{}
	for _, d := range a.resolve(cc.Value, c, 0) {
		got := callbackFns(d.v)
		if len(got) != 1 || !cand[got[0]] {
			return fns, "dynamic"
		}
		bound[got[0]] = true
	}
	if len(bound) == 0 || len(bound) == len(fns) {
		return fns, "dynamic"
	}
	var out []*ssa.Function
	for _, f := range fns {
		if bound[f] {
			out = append(out, f)
		}
	}
	return out, "dynamic (bound on this call string)"
}

var asyncCallback = regexp.MustCompile(`errgroup\.Group\)\.Go|sync\.WaitGroup\)\.Go|time\.AfterFunc`)

func callbackFns(v ssa.Value) []*ssa.Function {
	switch x := v.(type) {
	case *ssa.MakeClosure:
		return []*ssa.Function{x.Fn.(*ssa.Function)}
	case *ssa.Function:
		return []*ssa.Function{x}
	case *ssa.MakeInterface:
		return callbackFns(x.X)
	case *ssa.ChangeType:
		return callbackFns(x.X)
	}
	return nil
}

func clone(p []Step) []Step { return append([]Step{}, p...) }

var networkCall = regexp.MustCompile(`^(\(\*net/http\.Client\)\.(Do|Get|Post|PostForm|Head)|net/http\.(Get|Post|PostForm|Head)|net\.Dial|\(\*net\.Dialer\)\.Dial|net/smtp\.|\(\*net/smtp\.Client\)|crypto/tls\.Dial|\(\*crypto/tls\.Dialer\)\.Dial)`)
var fsCall = regexp.MustCompile(`^(os\.(WriteFile|Create|CreateTemp|OpenFile|Remove|RemoveAll|Rename|Mkdir|MkdirAll|MkdirTemp|Truncate|Chmod|Chown|Symlink|Link)|\(\*os\.File\)\.(Write|WriteString|WriteAt|Truncate|Sync)|io/ioutil\.WriteFile)`)

func (x *explorer) sink(site ssa.CallInstruction, fns []*ssa.Function, kind string, fn *ssa.Function, c ctx, path []Step, async *AsyncContext) *Effect {
	a := x.a
	cc := site.Common()
	method := ""
	var recv ssa.Value
	var args []ssa.Value
	if cc.IsInvoke() {
		method = cc.Method.Name()
		recv = cc.Value
		args = cc.Args
	} else if f := cc.StaticCallee(); f != nil && f.Signature.Recv() != nil && len(cc.Args) > 0 {
		method = f.Name()
		recv = cc.Args[0]
		args = cc.Args[1:]
	}
	name := ""
	if kind == "external" {
		name = qualified(fns[0])
	}
	at := a.pos(site.Pos())
	step := Step{Function: a.id(fn), At: at}
	base := &Effect{At: at, Function: a.id(fn), Path: append(clone(path[:len(path)-1]), step), Async: async}
	isSQL := false
	if sqlMethods[method] && recv != nil {
		t := types.TypeString(recv.Type(), nil)
		if strings.HasPrefix(t, "*database/sql.") {
			isSQL = true
		} else if cc.IsInvoke() && len(args) >= 2 && types.TypeString(args[0].Type(), nil) == "context.Context" && types.TypeString(args[1].Type(), nil) == "string" {
			isSQL = true // an interface over database/sql (an executor or querier type)
		} else if cc.IsInvoke() && len(args) >= 1 && types.TypeString(args[0].Type(), nil) == "string" && !strings.HasSuffix(method, "Context") {
			isSQL = true
		}
	}
	if isSQL {
		base.Kind = "sql"
		base.Method = method
		qi := 0
		if strings.HasSuffix(method, "Context") {
			qi = 1
		}
		base.Statement = a.origins(args[qi], c)
		rest := args[qi+1:]
		if cc.Signature().Variadic() && len(rest) > 0 {
			last := rest[len(rest)-1]
			// the variadic slice: positional when built in place, a set otherwise
			if sl, ok := last.(*ssa.Slice); ok {
				if al, ok := sl.X.(*ssa.Alloc); ok {
					for _, el := range a.elementsByIndex(al, c) {
						base.Args = append(base.Args, settle(a.classify(el)))
					}
				} else {
					a.begin()
					base.Spread = a.classify(a.spreadDefs(last, c, 0))
				}
			} else if _, isConst := last.(*ssa.Const); !isConst {
				a.begin()
				base.Spread = a.classify(a.spreadDefs(last, c, 0))
			}
			rest = rest[:len(rest)-1]
		}
		for _, r := range rest {
			base.Args = append(base.Args, a.origins(r, c))
		}
		base.Executor = a.executor(recv, c)
		base.Guards = x.guards(site, c)
		return base
	}
	if name != "" && networkCall.MatchString(name) {
		base.Kind = "network"
		base.Method = name
		for _, r := range cc.Args {
			base.Args = append(base.Args, a.origins(r, c))
		}
		base.Guards = x.guards(site, c)
		return base
	}
	if name != "" && fsCall.MatchString(name) {
		base.Kind = "filesystem"
		base.Method = name
		for _, r := range cc.Args {
			base.Args = append(base.Args, a.origins(r, c))
		}
		base.Guards = x.guards(site, c)
		return base
	}
	return nil
}

// elementsByIndex: per element of a variadic literal, its values.
func (a *analysis) elementsByIndex(al *ssa.Alloc, c ctx) [][]def {
	byIdx := map[int64][]def{}
	maxIdx := int64(-1)
	for _, r := range *al.Referrers() {
		ia, ok := r.(*ssa.IndexAddr)
		if !ok {
			continue
		}
		k, ok := ia.Index.(*ssa.Const)
		if !ok || k.Value == nil {
			continue
		}
		var idx int64
		fmt.Sscan(k.Value.ExactString(), &idx)
		for _, s := range *ia.Referrers() {
			if st, ok := s.(*ssa.Store); ok && st.Addr == ia {
				a.begin()
				byIdx[idx] = append(byIdx[idx], a.resolve(st.Val, c, 0)...)
				if idx > maxIdx {
					maxIdx = idx
				}
			}
		}
	}
	out := make([][]def, maxIdx+1)
	for i := int64(0); i <= maxIdx; i++ {
		out[i] = byIdx[i]
	}
	return out
}

// executor: what the statement runs on: a transaction (where it begins, commits and rolls back), the database handle, or
// something not established.
func (a *analysis) executor(recv ssa.Value, c ctx) *Executor {
	a.begin()
	switch t := types.TypeString(recv.Type(), nil); {
	case strings.HasSuffix(t, "database/sql.DB"):
		return &Executor{Kind: "database", Detail: "the database handle: each statement commits on its own"}
	}
	// A *sql.Conn is traced to where it was obtained, like any other receiver: a transaction written in SQL on it
	// (BEGIN ... COMMIT) covers the statements run on it directly, not only those run through a helper.
	for _, t := range a.concreteTypes(recv, c, 0) {
		if strings.HasSuffix(t, "database/sql.Tx") {
			break
		}
		if strings.HasSuffix(t, "database/sql.DB") {
			return &Executor{Kind: "database", Detail: "the database handle (passed as an interface): each statement commits on its own"}
		}
	}
	ds := a.resolve(recv, c, 0)
	var ex *Executor
	for _, d := range ds {
		t := types.TypeString(d.v.Type(), nil)
		var e Executor
		switch v := d.v.(type) {
		case *ssa.Call:
			name := ""
			if f := v.Common().StaticCallee(); f != nil {
				name = qualified(f)
			}
			if strings.Contains(name, "database/sql.DB).Begin") || strings.Contains(name, "database/sql.Conn).BeginTx") {
				e.Kind = "transaction"
				e.Begin = []string{a.pos(v.Pos())}
				a.txLifecycle(v, &e)
			} else if strings.Contains(name, "database/sql.DB).Conn") {
				e.Kind = "connection"
				e.Detail = "a dedicated connection obtained at " + a.pos(v.Pos())
				a.sqlTxStatements(v, &e)
			} else {
				e.Kind = "unknown"
				e.Detail = "returned by " + name
			}
		default:
			switch {
			case strings.HasSuffix(t, "database/sql.Tx"):
				e.Kind = "transaction"
				e.Detail = "a transaction whose beginning is not traced"
			case strings.HasSuffix(t, "database/sql.DB"):
				e.Kind = "database"
				e.Detail = "the database handle: each statement commits on its own"
			case strings.HasSuffix(t, "database/sql.Conn"):
				e.Kind = "connection"
			default:
				e.Kind = "unknown"
				e.Detail = fmt.Sprintf("%s (%T)", t, d.v)
			}
		}
		if ex == nil {
			cp := e
			ex = &cp
		} else if ex.Kind != e.Kind {
			ex.Kind = "conditional: " + ex.Kind + " or " + e.Kind
			ex.Begin = append(ex.Begin, e.Begin...)
			ex.Commit = append(ex.Commit, e.Commit...)
		}
	}
	if ex == nil {
		ex = &Executor{Kind: "unknown"}
	}
	return ex
}

// sqlTxStatements: on a dedicated connection, the BEGIN / COMMIT / ROLLBACK statements its function (and the closures
// it defers) executes on it: a transaction written in SQL. Structure only, as with txLifecycle.
func (a *analysis) sqlTxStatements(conn *ssa.Call, e *Executor) {
	fn := conn.Parent()
	var walk func(f *ssa.Function, deferred bool)
	walk = func(f *ssa.Function, deferred bool) {
		for _, b := range f.Blocks {
			for _, ins := range b.Instrs {
				ci, ok := ins.(ssa.CallInstruction)
				if !ok {
					continue
				}
				cc := ci.Common()
				if _, isDefer := ins.(*ssa.Defer); isDefer && f == fn {
					for _, cb := range callbackFns(cc.Value) {
						walk(cb, true)
					}
					continue
				}
				callee := cc.StaticCallee()
				if callee == nil || callee.Name() != "ExecContext" || len(cc.Args) < 3 {
					continue
				}
				k, ok := cc.Args[2].(*ssa.Const)
				if !ok || k.Value == nil || k.Value.Kind() != constant.String {
					continue
				}
				switch q := strings.ToUpper(strings.TrimSpace(constant.StringVal(k.Value))); {
				case strings.HasPrefix(q, "BEGIN"):
					e.Kind = "transaction"
					e.Begin = appendUnique(e.Begin, a.pos(ci.Pos()))
				case strings.HasPrefix(q, "COMMIT"):
					e.Commit = appendUnique(e.Commit, a.pos(ci.Pos()))
				case strings.HasPrefix(q, "ROLLBACK"):
					e.Rollback = appendUnique(e.Rollback, a.pos(ci.Pos()))
					if deferred {
						e.Deferred = true
					}
				}
			}
		}
	}
	walk(fn, false)
	if e.Kind == "transaction" {
		e.Detail += "; BEGIN, COMMIT and ROLLBACK are SQL statements on it"
	}
	sort.Strings(e.Commit)
	sort.Strings(e.Rollback)
}

// concreteTypes: the static types of the values an interface parameter is given by the callers on the call string.
func (a *analysis) concreteTypes(v ssa.Value, c ctx, depth int) []string {
	if depth > 12 {
		return nil
	}
	switch x := v.(type) {
	case *ssa.MakeInterface:
		return []string{types.TypeString(x.X.Type(), nil)}
	case *ssa.ChangeInterface:
		return a.concreteTypes(x.X, c, depth+1)
	case *ssa.Phi:
		var out []string
		for _, e := range x.Edges {
			out = append(out, a.concreteTypes(e, c, depth+1)...)
		}
		return out
	case *ssa.Parameter:
		if c.top() == x.Parent() && c[len(c)-1].site != nil {
			if arg := argFor(c[len(c)-1].site.Common(), x.Parent(), x); arg != nil {
				return a.concreteTypes(arg, c[:len(c)-1], depth+1)
			}
		}
	}
	if _, isIface := v.Type().Underlying().(*types.Interface); !isIface {
		return []string{types.TypeString(v.Type(), nil)}
	}
	return nil
}

// txLifecycle: Commit and Rollback calls on the transaction begun at call, in its function, and whether a rollback is
// deferred. Structure only: what happens on failure is not established by it.
func (a *analysis) txLifecycle(begin *ssa.Call, e *Executor) {
	fn := begin.Parent()
	uses := map[ssa.Value]bool{}
	for _, r := range *begin.Referrers() {
		if ex, ok := r.(*ssa.Extract); ok && ex.Index == 0 {
			uses[ex] = true
		}
	}
	isTx := func(v ssa.Value) bool {
		a.begin()
		for _, d := range a.resolve(v, nil, 0) {
			if c, ok := d.v.(*ssa.Call); ok && c == begin {
				return true
			}
		}
		return false
	}
	var walk func(f *ssa.Function, deferred bool)
	walk = func(f *ssa.Function, deferred bool) {
		for _, b := range f.Blocks {
			for _, ins := range b.Instrs {
				ci, ok := ins.(ssa.CallInstruction)
				if !ok {
					continue
				}
				cc := ci.Common()
				_, isDefer := ins.(*ssa.Defer)
				if callee := cc.StaticCallee(); callee != nil {
					m := callee.Name()
					if (m == "Commit" || m == "Rollback") && callee.Signature.Recv() != nil && strings.HasSuffix(types.TypeString(callee.Signature.Recv().Type(), nil), "database/sql.Tx") && len(cc.Args) > 0 {
						if isTx(cc.Args[0]) || f != fn {
							if m == "Commit" {
								e.Commit = appendUnique(e.Commit, a.pos(ci.Pos()))
							} else {
								e.Rollback = appendUnique(e.Rollback, a.pos(ci.Pos()))
								if isDefer || deferred {
									e.Deferred = true
								}
							}
						}
					}
				}
				if isDefer && f == fn {
					for _, cb := range callbackFns(cc.Value) {
						walk(cb, true)
					}
				}
			}
		}
	}
	walk(fn, false)
	sort.Strings(e.Commit)
	sort.Strings(e.Rollback)
}

// guards: the conditions in each function of the call string that decide whether the effect is reached: an if
// statement (with all of its && and || parts) one of whose outcomes cannot reach the effect and returns instead.
func (x *explorer) guards(site ssa.Instruction, c ctx) []Guard {
	a := x.a
	out := []Guard{}
	for lvl := len(c) - 1; lvl >= 0; lvl-- {
		fn := c[lvl].fn
		var at ssa.Instruction = site
		if lvl < len(c)-1 {
			at = c[lvl+1].site
		}
		if at == nil || at.Parent() != fn {
			continue
		}
		target := at.Block()
		lc := c[:lvl+1]
		for _, b := range fn.Blocks {
			if len(b.Instrs) == 0 || b.Comment == "cond.true" || b.Comment == "cond.false" {
				continue
			}
			if _, ok := b.Instrs[len(b.Instrs)-1].(*ssa.If); !ok || b == target || !reaches(b, target) {
				continue
			}
			chain, outcomes := condChain(b)
			if chain[target] {
				continue
			}
			var reach, stop []*ssa.BasicBlock
			stopErr := false
			for _, o := range outcomes {
				if reaches(o, target) {
					reach = append(reach, o)
				} else if ok, e := exits(o, target); ok {
					stop = append(stop, o)
					stopErr = stopErr || e
				}
			}
			if len(stop) == 0 || len(reach) == 0 {
				continue
			}
			head := b.Instrs[len(b.Instrs)-1].(*ssa.If)
			g := Guard{At: a.pos(condPos(head)), Function: a.id(fn), Text: a.line(condPos(head)), Other: "returns"}
			if stopErr {
				g.Other = "returns-error"
			}
			// the effect is reached on the condition's true outcome when the then-block (or the loop body) reaches it
			for _, o := range reach {
				if o.Comment == "if.then" || o.Comment == "for.body" || o.Comment == "rangeiter.body" {
					g.Taken = true
				}
			}
			var blocks []*ssa.BasicBlock
			for cb := range chain {
				blocks = append(blocks, cb)
			}
			sort.Slice(blocks, func(i, j int) bool { return blocks[i].Index < blocks[j].Index })
			for _, cb := range blocks {
				iff := cb.Instrs[len(cb.Instrs)-1].(*ssa.If)
				kind, ops := a.condition(iff.Cond, lc)
				g.Clauses = append(g.Clauses, Clause{At: a.pos(condPos(iff)), Kind: kind, Operands: ops})
			}
			out = append(out, g)
		}
	}
	return out
}

// condChain: the blocks evaluating one if condition (the head and its && / || parts) and the blocks it leads to.
func condChain(head *ssa.BasicBlock) (map[*ssa.BasicBlock]bool, []*ssa.BasicBlock) {
	chain := map[*ssa.BasicBlock]bool{head: true}
	var outcomes []*ssa.BasicBlock
	seenOut := map[*ssa.BasicBlock]bool{}
	q := []*ssa.BasicBlock{head}
	for len(q) > 0 {
		b := q[0]
		q = q[1:]
		for _, s := range b.Succs {
			if (s.Comment == "cond.true" || s.Comment == "cond.false") && len(s.Instrs) > 0 {
				if _, ok := s.Instrs[len(s.Instrs)-1].(*ssa.If); ok {
					if !chain[s] {
						chain[s] = true
						q = append(q, s)
					}
					continue
				}
			}
			if !chain[s] && !seenOut[s] {
				seenOut[s] = true
				outcomes = append(outcomes, s)
			}
		}
	}
	return chain, outcomes
}

func condPos(i *ssa.If) token.Pos {
	if p := i.Cond.Pos(); p.IsValid() {
		return p
	}
	if p := i.Pos(); p.IsValid() {
		return p
	}
	for _, ins := range i.Block().Instrs {
		if p := ins.Pos(); p.IsValid() {
			return p
		}
	}
	return i.Parent().Pos()
}

func (a *analysis) condition(v ssa.Value, c ctx) (string, [][]Origin) {
	switch x := v.(type) {
	case *ssa.BinOp:
		switch x.Op {
		case token.EQL, token.NEQ, token.LSS, token.GTR, token.LEQ, token.GEQ:
			isNil := func(v ssa.Value) bool { k, ok := v.(*ssa.Const); return ok && k.Value == nil }
			if isNil(x.Y) || isNil(x.X) {
				other := x.X
				if isNil(x.X) {
					other = x.Y
				}
				if types.TypeString(other.Type(), nil) == "error" {
					return "error-check", nil
				}
				return "nil-check", nil
			}
			return "comparison", [][]Origin{a.origins(x.X, c), a.origins(x.Y, c)}
		}
	case *ssa.UnOp:
		if x.Op == token.NOT {
			return a.condition(x.X, c)
		}
	case *ssa.Call:
		var ops [][]Origin
		for _, arg := range x.Common().Args {
			ops = append(ops, a.origins(arg, c))
		}
		return "call", ops
	}
	return "other", [][]Origin{a.origins(v, c)}
}

func reaches(from, to *ssa.BasicBlock) bool {
	seen := map[*ssa.BasicBlock]bool{}
	var q = []*ssa.BasicBlock{from}
	for len(q) > 0 {
		b := q[0]
		q = q[1:]
		if b == to {
			return true
		}
		if seen[b] {
			continue
		}
		seen[b] = true
		q = append(q, b.Succs...)
	}
	return false
}

// exits: whether a return (or panic) is reachable from `from` without passing `avoid`, and whether one returns an error.
func exits(from, avoid *ssa.BasicBlock) (bool, bool) {
	seen := map[*ssa.BasicBlock]bool{}
	q := []*ssa.BasicBlock{from}
	found, withErr := false, false
	for len(q) > 0 {
		b := q[0]
		q = q[1:]
		if b == avoid || seen[b] {
			continue
		}
		seen[b] = true
		switch t := b.Instrs[len(b.Instrs)-1].(type) {
		case *ssa.Return:
			found = true
			if n := len(t.Results); n > 0 && types.TypeString(t.Results[n-1].Type(), nil) == "error" {
				if k, ok := t.Results[n-1].(*ssa.Const); !ok || k.Value != nil {
					withErr = true
				}
			}
		case *ssa.Panic:
			found = true
			withErr = true
		}
		q = append(q, b.Succs...)
	}
	return found, withErr
}

// send: a channel send on the path; for a package-level channel, the functions receiving from it are followed as async.
func (x *explorer) send(ins ssa.Instruction, ch ssa.Value, fn *ssa.Function, c ctx, path []Step, async *AsyncContext, drop bool) {
	a := x.a
	at := a.pos(ins.Pos())
	desc := "sends on a channel"
	var g *ssa.Global
	a.begin()
	for _, d := range a.resolve(ch, c, 0) {
		if gg, ok := d.v.(*ssa.Global); ok {
			g = gg
		}
	}
	if u, ok := ch.(*ssa.UnOp); ok && u.Op == token.MUL {
		if gg, ok := u.X.(*ssa.Global); ok {
			g = gg
		}
	}
	target := ""
	if g != nil {
		target = g.Pkg.Pkg.Path() + "." + g.Name()
		desc = "sends on the package channel " + target
	}
	if drop {
		desc += "; a select with a default branch: the value is dropped when the channel is full"
	}
	x.entry.Effects = append(x.entry.Effects, &Effect{Kind: "channel-send", At: at, Function: a.id(fn), Method: "send", Target: target, Path: append(clone(path[:len(path)-1]), Step{Function: a.id(fn), At: at}), Guards: x.guards(ins, c), Async: async, Description: desc})
	if g == nil || x.chans[g] {
		return
	}
	x.chans[g] = true
	for _, r := range a.receivers(g) {
		x.visit(r, c.push(r, nil), append(clone(path[:len(path)-1]), Step{Function: a.id(fn), At: at, Dispatch: "channel " + target, Async: true}, Step{Function: a.id(r)}), &AsyncContext{Via: "channel " + target, At: at})
	}
}

// receivers: functions that receive from (or range over) the package channel g.
func (a *analysis) receivers(g *ssa.Global) []*ssa.Function {
	var out []*ssa.Function
	for _, f := range a.sorted() {
		for _, b := range f.Blocks {
			for _, ins := range b.Instrs {
				var ch ssa.Value
				switch i := ins.(type) {
				case *ssa.UnOp:
					if i.Op == token.ARROW {
						ch = i.X
					}
				case *ssa.Range:
					ch = i.X
				}
				if u, ok := ch.(*ssa.UnOp); ok && u.Op == token.MUL && u.X == g {
					out = append(out, f)
				}
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return a.id(out[i]) < a.id(out[j]) })
	return out
}

func (a *analysis) asyncInventory() []AsyncSite {
	var out []AsyncSite
	chans := map[*ssa.Global]*AsyncSite{}
	for _, f := range a.sorted() {
		for _, b := range f.Blocks {
			for _, ins := range b.Instrs {
				switch i := ins.(type) {
				case *ssa.Go:
					fns, _ := a.callees(i)
					t := ""
					for _, g := range fns {
						t += a.id(g) + " "
					}
					out = append(out, AsyncSite{Kind: "goroutine", At: a.pos(i.Pos()), Function: a.id(f), Target: strings.TrimSpace(t), Storage: "in-process goroutine: not persisted; lost if the process stops"})
				case *ssa.Store:
					if g, ok := i.Addr.(*ssa.Global); ok {
						if mc, ok := i.Val.(*ssa.MakeChan); ok {
							s := &AsyncSite{Kind: "channel", At: a.pos(mc.Pos()), Function: a.id(f), Channel: g.Pkg.Pkg.Path() + "." + g.Name(), Buffer: a.constText(mc.Size), Storage: "in-process channel: not persisted; values in it are lost if the process stops"}
							chans[g] = s
						}
					}
				}
			}
		}
	}
	var globals []*ssa.Global
	for g := range chans {
		globals = append(globals, g)
	}
	sort.Slice(globals, func(i, j int) bool { return chans[globals[i]].Channel < chans[globals[j]].Channel })
	for _, g := range globals {
		s := chans[g]
		for _, r := range a.receivers(g) {
			s.Receivers = append(s.Receivers, a.id(r))
		}
		for _, f := range a.sorted() {
			for _, b := range f.Blocks {
				for _, ins := range b.Instrs {
					var chv []ssa.Value
					nonBlocking := false
					switch i := ins.(type) {
					case *ssa.Send:
						chv = []ssa.Value{i.Chan}
					case *ssa.Select:
						nonBlocking = !i.Blocking
						for _, st := range i.States {
							if st.Dir == types.SendOnly {
								chv = append(chv, st.Chan)
							}
						}
					}
					for _, v := range chv {
						if u, ok := v.(*ssa.UnOp); ok && u.Op == token.MUL && u.X == g {
							s.Senders = appendUnique(s.Senders, a.id(f))
							if nonBlocking {
								s.Drop = appendUnique(s.Drop, a.pos(ins.Pos()))
							}
						}
					}
				}
			}
		}
		sort.Strings(s.Senders)
		out = append(out, *s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].At < out[j].At })
	return out
}

func (a *analysis) constText(v ssa.Value) string {
	if k, ok := v.(*ssa.Const); ok && k.Value != nil {
		return k.Value.ExactString()
	}
	return "not a constant"
}

// classOf: what an external or unresolved call may do, by the package it belongs to. A call not on these lists is
// "unknown": it is not assumed to have no effect.
// invokeClass: an interface call with no implementation in the module. When database/sql's handles implement the
// interface (a module's executor interface over *sql.DB and *sql.Tx), it is a data call; otherwise the interface's own
// package decides, as for an external call (net.Conn is network, io.Writer stays unknown: a file or a socket).
func (a *analysis) invokeClass(cc *ssa.CallCommon, callee string) string {
	iface, ok := cc.Value.Type().Underlying().(*types.Interface)
	if !ok {
		return "unknown"
	}
	if p := a.prog.ImportedPackage("database/sql"); p != nil {
		for _, name := range []string{"DB", "Tx", "Conn", "Stmt", "Row", "Rows"} {
			if t := p.Pkg.Scope().Lookup(name); t != nil && types.Implements(types.NewPointer(t.Type()), iface) {
				return "data"
			}
		}
	}
	name := callee
	if n, ok := types.Unalias(cc.Value.Type()).(*types.Named); ok && n.Obj().Pkg() != nil {
		name = n.Obj().Pkg().Path() + "." + cc.Method.Name() // classed by the interface's package: net.Conn's calls are net's
	}
	if c := classOf(name, "external"); c != "none-known" {
		return c
	}
	return "unknown" // a pure-looking package's interface can still be implemented by anything
}

func classOf(callee, dispatch string) string {
	if dispatch == "unresolved" {
		return "unknown"
	}
	n := strings.TrimLeft(callee, "(*")
	pkg := n
	if i := strings.Index(n, ")"); i >= 0 {
		pkg = n[:i]
	}
	if i := strings.LastIndex(pkg, "."); i >= 0 && !strings.Contains(pkg[i:], "/") {
		pkg = pkg[:i]
	}
	switch {
	case strings.HasPrefix(pkg, "database/sql"), strings.Contains(pkg, "gorm.io"), strings.Contains(pkg, "jmoiron/sqlx"), strings.Contains(pkg, "redis"), strings.Contains(pkg, "lib/pq"), strings.Contains(pkg, "pgx"), strings.Contains(pkg, "go-sql-driver"), strings.Contains(pkg, "sqlite"):
		return "data"
	case strings.Contains(pkg, "jwt"), strings.Contains(pkg, "oauth2"), strings.Contains(pkg, "bcrypt"), strings.Contains(pkg, "/auth"), strings.Contains(pkg, "webauthn"), strings.Contains(pkg, "oidc"):
		return "authorization"
	case pkg == "net/http" && (strings.Contains(callee, "Client") || regexp.MustCompile(`net/http\.(Get|Post|PostForm|Head)$`).MatchString(callee)), pkg == "net", pkg == "net/smtp", pkg == "crypto/tls" && strings.Contains(callee, "Dial"), strings.Contains(pkg, "aws-sdk"), strings.HasPrefix(pkg, "github.com/aws"), strings.Contains(callee, "grpc.ClientConn"), strings.Contains(pkg, "openai"), strings.Contains(pkg, "anthropic"):
		return "network"
	case pkg == "os" && fsCall.MatchString(n), pkg == "io/ioutil", pkg == "os" && strings.Contains(callee, "os.File"), strings.HasPrefix(pkg, "io/fs"), pkg == "path/filepath" && strings.Contains(callee, "Walk"):
		return "filesystem"
	case strings.Contains(pkg, "errgroup"), pkg == "sync" && strings.Contains(callee, "WaitGroup"), strings.Contains(callee, "time.AfterFunc"), strings.Contains(callee, "NewTicker"), strings.Contains(callee, "NewTimer"):
		return "async"
	case pkg == "os" && strings.Contains(callee, "Exit"), pkg == "os/signal", strings.Contains(callee, "log.Fatal"), pkg == "runtime":
		return "lifecycle"
	case pkg == "log/slog", pkg == "log":
		return "logging"
	case pure.MatchString(pkg + "."), pkg == "encoding/json", pkg == "encoding/base64", pkg == "encoding/hex", pkg == "time", pkg == "context", pkg == "sync", pkg == "regexp", pkg == "unicode/utf8", pkg == "net/url", pkg == "google.golang.org/grpc/status", pkg == "google.golang.org/grpc/codes", strings.HasPrefix(pkg, "google.golang.org/protobuf"), pkg == "crypto/sha256", pkg == "crypto/hmac", pkg == "html", pkg == "mime", pkg == "io":
		return "none-known"
	}
	return "unknown"
}

func (a *analysis) unresolvedInventory() UnresolvedSum {
	s := UnresolvedSum{ByClass: map[string]int{}}
	for _, e := range a.unresolved {
		s.Total++
		s.ByClass[e.Dispatch+":"+e.Class]++
		s.Sites = append(s.Sites, e)
	}
	sort.Slice(s.Sites, func(i, j int) bool { return s.Sites[i].At+s.Sites[i].Callee < s.Sites[j].At+s.Sites[j].Callee })
	return s
}
