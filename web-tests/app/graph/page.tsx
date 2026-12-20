"use client";
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type Simulation } from "d3-force";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { Edge, Node } from "../../lib/graph.ts";
import "./graph.css";

type N = Node & { x: number; y: number; fx?: number | null; fy?: number | null; r: number; deg: number };
type L = { source: N; target: N; rel: string };

const KINDS: Record<string, [string, string]> = {
  person: ["You", "#f5b544"], experience: ["Roles", "#f472b6"], education: ["Education", "#a78bfa"], project: ["Projects", "#4ade80"],
  tech: ["Skills & tools", "#60a5fa"], org: ["Organisations", "#cbd5e1"], area: ["Areas", "#737389"], achievement: ["Achievements", "#facc15"],
  memory: ["Memories", "#fb923c"], answer: ["Answers", "#2dd4bf"], claim: ["Gaps", "#f87171"], avoid: ["Avoid", "#ef4444"],
  link: ["Links", "#38bdf8"], goal: ["Target", "#fde68a"], application: ["Applications", "#c084fc"],
};
const color = (kind: string) => KINDS[kind]?.[1] ?? "#888";
const KEY = "profileinator-token";
// your story: always labelled, whatever the zoom
const MAIN = ["person", "experience", "education"];

export default function GraphPage() {
  const [data, setData] = useState<{ nodes: Node[]; edges: Edge[] } | null>(null);
  const [state, setState] = useState<"loading" | "locked" | "ready">("loading");
  const [error, setError] = useState("");
  const [hidden, setHidden] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [find, setFind] = useState("");
  const canvas = useRef<HTMLCanvasElement>(null);
  const graph = useRef<{ nodes: N[]; links: L[]; near: Map<string, Set<string>>; sim?: Simulation<N, undefined> }>({ nodes: [], links: [], near: new Map() });
  const view = useRef({ x: 0, y: 0, k: 1 });
  const ui = useRef({ hidden, selected, hover: null as string | null, find });
  ui.current = { ...ui.current, hidden, selected, find };

  const load = useCallback(async (token: string) => {
    setError("");
    const r = await fetch("/api/graph", { headers: { authorization: `Bearer ${token}` } }).catch(() => null);
    if (!r?.ok) {
      if (r?.status === 401) localStorage.removeItem(KEY);
      setError(r?.status === 401 ? "That token was not accepted." : "Could not load the graph. Try again.");
      return setState("locked");
    }
    localStorage.setItem(KEY, token);
    setData(await r.json());
    setState("ready");
  }, []);

  useEffect(() => {
    const token = localStorage.getItem(KEY);
    if (token) load(token);
    else setState("locked");
  }, [load]);

  const draw = useCallback(() => {
    const c = canvas.current;
    if (!c) return;
    const g = c.getContext("2d")!;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    if (c.width !== Math.round(w * dpr)) c.width = Math.round(w * dpr);
    if (c.height !== Math.round(h * dpr)) c.height = Math.round(h * dpr);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const { x, y, k } = view.current;
    const { hidden, selected, hover, find } = ui.current;
    const { nodes, links, near } = graph.current;
    const focus = hover ?? selected;
    const q = find.trim().toLowerCase();
    const shown = (n: N) => !hidden.includes(n.kind);
    const lit = (n: N) => (focus ? n.id === focus || near.get(focus)?.has(n.id) : !q || n.label.toLowerCase().includes(q));
    const sx = (n: N) => n.x * k + x, sy = (n: N) => n.y * k + y;

    g.lineWidth = 1;
    for (const l of links) {
      if (!shown(l.source) || !shown(l.target)) continue;
      const on = focus && (l.source.id === focus || l.target.id === focus);
      g.strokeStyle = on ? color(l.source.id === focus ? l.target.kind : l.source.kind) : focus || q ? "rgba(255,255,255,0.025)" : "rgba(255,255,255,0.075)";
      g.globalAlpha = on ? 0.75 : 1;
      g.beginPath();
      g.moveTo(sx(l.source), sy(l.source));
      g.lineTo(sx(l.target), sy(l.target));
      g.stroke();
    }

    const size = (n: N) => Math.max(2.5, n.r * Math.min(1.8, Math.max(0.55, k)));
    for (const n of nodes) {
      if (!shown(n)) continue;
      g.globalAlpha = lit(n) ? 1 : 0.13;
      g.fillStyle = color(n.kind);
      g.shadowColor = color(n.kind);
      g.shadowBlur = n.id === focus || n.kind === "person" ? 22 : n.deg > 8 ? 10 : 0;
      g.beginPath();
      g.arc(sx(n), sy(n), size(n), 0, Math.PI * 2);
      g.fill();
      if (n.id === selected) {
        g.lineWidth = 2;
        g.strokeStyle = "#fff";
        g.stroke();
      }
    }
    g.shadowBlur = 0;

    // most connected labels first; a label that would cover another is skipped until you zoom in
    const taken: number[][] = [];
    g.textAlign = "center";
    g.textBaseline = "top";
    g.lineJoin = "round";
    g.lineWidth = 3;
    g.strokeStyle = "rgba(10,10,13,0.9)";
    const order = [...nodes].sort((a, b) => Number(b.id === focus) - Number(a.id === focus) || Number(MAIN.includes(b.kind)) - Number(MAIN.includes(a.kind)) || b.r - a.r);
    for (const n of order) {
      if (!shown(n) || !lit(n)) continue;
      const big = n.kind === "person";
      if (!(focus || q) && n.r * k < 5 && !MAIN.includes(n.kind)) continue;
      g.font = `${big || n.id === focus ? "600 13px" : "11.5px"} ui-sans-serif, system-ui, sans-serif`;
      const text = n.label.length > 34 ? `${n.label.slice(0, 33)}…` : n.label;
      const tw = g.measureText(text).width, tx = sx(n), ty = sy(n) + size(n) + 3;
      const box = [tx - tw / 2 - 2, ty, tx + tw / 2 + 2, ty + 14];
      if (tx < -tw || tx > w + tw || ty < -14 || ty > h) continue;
      if (n.id !== focus && taken.some((o) => box[0] < o[2] && box[2] > o[0] && box[1] < o[3] && box[3] > o[1])) continue;
      taken.push(box);
      g.globalAlpha = 1;
      g.strokeText(text, tx, ty);
      g.fillStyle = big || n.id === focus ? "#fff" : "#c3c3cf";
      g.fillText(text, tx, ty);
    }
    g.globalAlpha = 1;
  }, []);

  const fit = useCallback(() => {
    const c = canvas.current, ns = graph.current.nodes.filter((n) => !ui.current.hidden.includes(n.kind));
    if (!c || !ns.length) return;
    const xs = ns.map((n) => n.x), ys = ns.map((n) => n.y);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const k = Math.min(2, (c.clientWidth - 80) / (x1 - x0 || 1), (c.clientHeight - 140) / (y1 - y0 || 1));
    view.current = { k, x: c.clientWidth / 2 - ((x0 + x1) / 2) * k, y: (c.clientHeight - 40) / 2 - ((y0 + y1) / 2) * k };
    draw();
  }, [draw]);

  const focusOn = useCallback((id: string) => {
    const n = graph.current.nodes.find((n) => n.id === id), c = canvas.current;
    if (!n || !c) return;
    const k = Math.max(view.current.k, 1.1);
    view.current = { k, x: c.clientWidth / 2 - n.x * k, y: c.clientHeight / 2 - n.y * k };
    setHidden((h) => h.filter((x) => x !== n.kind));
    setSelected(id);
    setFind("");
    requestAnimationFrame(draw);
  }, [draw]);

  useEffect(() => {
    if (!data) return;
    const near = new Map<string, Set<string>>(data.nodes.map((n) => [n.id, new Set()]));
    for (const e of data.edges) near.get(e.a)!.add(e.b), near.get(e.b)!.add(e.a);
    const nodes = data.nodes.map((n) => {
      const deg = near.get(n.id)!.size;
      return { ...n, deg, r: n.kind === "person" ? 16 : Math.max(MAIN.includes(n.kind) ? 9 : 0, Math.min(13, 3 + Math.sqrt(deg) * 1.5)) } as N;
    });
    // you stay in the middle
    for (const n of nodes) if (n.kind === "person") n.fx = n.fy = 0;
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const links: L[] = data.edges.map((e) => ({ source: byId.get(e.a)!, target: byId.get(e.b)!, rel: e.rel }));
    const sim = forceSimulation<N>(nodes)
      .force("link", forceLink<N, any>(links.map((l) => ({ ...l }))).distance((l: any) => (l.source.kind === "person" ? 190 : 55))
        .strength((l: any) => (l.source.kind === "person" ? 0.05 : 1 / Math.min(l.source.deg, l.target.deg))))
      .force("charge", forceManyBody<N>().strength((n) => (n.kind === "person" ? -1800 : -170)).distanceMax(700))
      .force("collide", forceCollide<N>((n) => n.r + 6))
      .force("x", forceX(0).strength(0.045))
      .force("y", forceY(0).strength(0.07))
      .stop();
    sim.tick(300);
    graph.current = { nodes, links, near, sim };
    sim.on("tick", draw);
    fit();
    return () => void sim.stop();
  }, [data, draw, fit]);

  useEffect(draw, [draw, hidden, selected, find]);

  useEffect(() => {
    const c = canvas.current;
    if (!c || state !== "ready") return;
    const pointers = new Map<number, { x: number; y: number }>();
    let dragged: N | null = null, moved = 0;
    const hit = (px: number, py: number) => {
      const { x, y, k } = view.current;
      return [...graph.current.nodes].reverse().find((n) => !ui.current.hidden.includes(n.kind) && Math.hypot(n.x * k + x - px, n.y * k + y - py) <= Math.max(9, n.r * k + 3)) ?? null;
    };
    const zoom = (px: number, py: number, f: number) => {
      const v = view.current, k = Math.min(5, Math.max(0.12, v.k * f));
      view.current = { k, x: px - ((px - v.x) / v.k) * k, y: py - ((py - v.y) / v.k) * k };
      draw();
    };
    const down = (e: PointerEvent) => {
      c.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      moved = 0;
      dragged = pointers.size === 1 ? hit(e.clientX, e.clientY) : null;
    };
    const move = (e: PointerEvent) => {
      const last = pointers.get(e.pointerId);
      if (!last) {
        const id = hit(e.clientX, e.clientY)?.id ?? null;
        c.style.cursor = id ? "pointer" : "";
        if (id !== ui.current.hover) (ui.current.hover = id), draw();
        return;
      }
      const dx = e.clientX - last.x, dy = e.clientY - last.y;
      moved += Math.abs(dx) + Math.abs(dy);
      if (pointers.size === 2) {
        const other = [...pointers].find(([id]) => id !== e.pointerId)![1];
        const before = Math.hypot(last.x - other.x, last.y - other.y), after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
        zoom((e.clientX + other.x) / 2, (e.clientY + other.y) / 2, after / (before || 1));
      } else if (dragged && moved > 4) {
        const { x, y, k } = view.current;
        dragged.fx = (e.clientX - x) / k;
        dragged.fy = (e.clientY - y) / k;
        graph.current.sim?.alphaTarget(0.2).restart();
      } else if (!dragged) {
        view.current.x += dx;
        view.current.y += dy;
        draw();
      }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    };
    const up = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (moved <= 4) setSelected(dragged?.id ?? null);
      if (dragged && dragged.kind !== "person") (dragged.fx = dragged.fy = null), graph.current.sim?.alphaTarget(0);
      dragged = null;
    };
    const wheel = (e: WheelEvent) => (e.preventDefault(), zoom(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0015)));
    const key = (e: KeyboardEvent) => e.key === "Escape" && (setSelected(null), setFind(""));
    c.addEventListener("pointerdown", down);
    c.addEventListener("pointermove", move);
    c.addEventListener("pointerup", up);
    c.addEventListener("pointercancel", up);
    c.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("resize", draw);
    window.addEventListener("keydown", key);
    return () => {
      c.removeEventListener("pointerdown", down);
      c.removeEventListener("pointermove", move);
      c.removeEventListener("pointerup", up);
      c.removeEventListener("pointercancel", up);
      c.removeEventListener("wheel", wheel);
      window.removeEventListener("resize", draw);
      window.removeEventListener("keydown", key);
    };
  }, [state, draw]);

  if (state === "loading") return <p className="card gate">Loading your graph…</p>;
  if (state === "locked")
    return (
      <form className="card gate" onSubmit={(e: FormEvent<HTMLFormElement>) => (e.preventDefault(), load(String(new FormData(e.currentTarget).get("token")).trim()))}>
        <h1>Your knowledge graph</h1>
        <div className="muted">Private. Paste your MCP_TOKEN to open it; this browser remembers it.</div>
        <input className="field" name="token" type="password" required autoComplete="current-password" aria-label="Token" placeholder="Token" />
        <button className="primary">Open graph</button>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
    );

  const { nodes, near, links } = graph.current;
  const current = nodes.find((n) => n.id === selected);
  const q = find.trim().toLowerCase();
  const matches = q ? nodes.filter((n) => n.label.toLowerCase().includes(q)).sort((a, b) => b.deg - a.deg).slice(0, 12) : [];
  const present = Object.keys(KINDS).filter((k) => data!.nodes.some((n) => n.kind === k));
  const groups = current
    ? present.map((k) => [k, [...(near.get(current.id) ?? [])].map((id) => nodes.find((n) => n.id === id)!).filter((n) => n.kind === k)] as const).filter(([, ns]) => ns.length)
    : [];
  const row = (n: N) => (
    <button className="row" onClick={() => focusOn(n.id)}>
      <span className="dot" style={{ background: color(n.kind) }} />
      <span>{n.label}</span>
    </button>
  );

  return (
    <main>
      <canvas ref={canvas} aria-label={`Knowledge graph with ${data!.nodes.length} items. Use the search box to browse it.`} />
      <div className="card top">
        <h1>Your knowledge graph</h1>
        <div className="muted">
          {nodes.length || data!.nodes.length} items, {links.length || data!.edges.length} connections ·{" "}
          <button onClick={fit}>Fit</button> · <button onClick={() => (localStorage.removeItem(KEY), location.reload())}>Lock</button>
        </div>
        <input className="field" type="search" aria-label="Search the graph" placeholder="Search a skill, project, role…" value={find}
          onChange={(e) => setFind(e.target.value)} onKeyDown={(e) => e.key === "Enter" && matches[0] && focusOn(matches[0].id)} />
        {q && <ul className="matches">{matches.map((n) => <li key={n.id}>{row(n)}</li>)}{!matches.length && <li className="muted">Nothing matches.</li>}</ul>}
      </div>
      <div className="card legend" role="group" aria-label="Show or hide kinds">
        {present.map((k) => (
          <button key={k} className="chip" aria-pressed={!hidden.includes(k)} onClick={() => setHidden((h) => (h.includes(k) ? h.filter((x) => x !== k) : [...h, k]))}>
            <span className="dot" style={{ background: color(k) }} />
            {KINDS[k][0]}
          </button>
        ))}
      </div>
      {current && (
        <aside className="card panel" aria-live="polite">
          <button className="close" aria-label="Close details" onClick={() => setSelected(null)}>×</button>
          <div className="muted" style={{ color: color(current.kind) }}>{KINDS[current.kind]?.[0]}</div>
          <h2>{current.label}</h2>
          {current.info.map((i) => <p key={i}>{/^https?:\/\//.test(i) ? <a href={i} target="_blank" rel="noreferrer">{i}</a> : i}</p>)}
          {groups.map(([k, ns]) => (
            <section key={k}>
              <h3>{KINDS[k][0]} ({ns.length})</h3>
              {ns.map((n) => <div key={n.id}>{row(n)}</div>)}
            </section>
          ))}
        </aside>
      )}
    </main>
  );
}
