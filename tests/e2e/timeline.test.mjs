// Timeline in the desktop app: the horizontal scrollbar below the tracks, notes dragged out of
// their track are deleted, chords from the Harmony window are units (a click selects the
// whole chord, dragging moves it) and the progression edits the selected chord clip live.
import { before, after } from "node:test";
import assert from "node:assert/strict";
import { startApp, makeTest, noteGeo, geoFns, sleep } from "./harness.mjs";

let app;
const test = makeTest(() => app);
before(async () => {
  app = await startApp();
});
after(async () => {
  await app?.close();
});

/** Track "Test" in note view: one clip from `clipStart`, `bars` bars long, with `notes`; 80 px per beat. */
async function setup({ clipStart = 4, bars = 1, notes = [] } = {}) {
  await app.reset();
  return app.eval(async (clipStart, bars, notes) => {
    await T.st.run({ type: "addTrack", track: { id: 0, name: "Test", kind: "instrument" } });
    const t = T.st.snapshot.peek().project.tracks.at(-1);
    if (t.view !== "notes") await T.st.run({ type: "setTrack", trackId: t.id, patch: { view: "notes" } });
    await T.st.run({ type: "addClip", trackId: t.id, clip: { id: 0, name: "Noten", startBeats: clipStart, source: { type: "notes", lengthBeats: 4 * bars, notes } } });
    T.pr.pitchViews.update((m) => ({ ...m, [t.id]: { low: 55, span: 21 } }));
    T.st.viewport.value = { pxPerBeat: 80, scrollX: 0, scrollY: 0 };
    T.st.showPanel("spuren");
    await T.sleep(250);
    return t.id;
  }, clipStart, bars, notes);
}

const hbar = () => app.eval(() => {
  const bar = document.querySelector("kw-timeline .tl-hscroll");
  const r = bar.getBoundingClientRect();
  const th = bar.querySelector(".thumb").getBoundingClientRect();
  return { hidden: bar.hidden, x: r.x, y: r.y + r.height / 2, w: r.width, thumb: { x: th.x, w: th.width }, scrollX: T.st.viewport.peek().scrollX };
});

test("scrollbar: the thumb shows the visible part; dragging it scrolls, a click beside it pages", async () => {
  await setup({ clipStart: 0, bars: 32, notes: [{ pitch: 60, startBeats: 0, lengthBeats: 1, velocity: 100 }] });
  const b = await hbar();
  assert.equal(b.hidden, false);
  assert.ok(b.thumb.w < b.w / 3, `thumb ${b.thumb.w} of ${b.w}`);
  await app.drag([b.thumb.x + b.thumb.w / 2, b.y], [b.thumb.x + b.thumb.w / 2 + 100, b.y], { steps: 10 });
  const a = await hbar();
  assert.ok(Math.abs(a.thumb.x - b.thumb.x - 100) < 3, `thumb followed: ${a.thumb.x - b.thumb.x}`);
  assert.ok(a.scrollX > 0);
  await app.eval(() => { T.st.viewport.value = { ...T.st.viewport.peek(), scrollX: 0 }; });
  await sleep(150);
  const c = await hbar();
  await app.click(c.thumb.x + c.thumb.w + 40, c.y);
  assert.ok(Math.abs((await hbar()).scrollX - 0.9 * c.w) < 2, "paged by most of a view");
});

test("notes dragged out of their track are deleted in one undo step", async () => {
  const id = await setup({ notes: [{ pitch: 60, startBeats: 0, lengthBeats: 1, velocity: 100 }, { pitch: 64, startBeats: 1, lengthBeats: 1, velocity: 100 }] });
  const geo = await noteGeo(app, id);
  const g = geoFns(geo);
  const lanesBottom = geo.rowY + Math.max(...Object.values(geo.lanes)) + geo.laneH;
  const info = await app.drag([g.X(5.4), g.Y(64)], [g.X(5.4), lanesBottom + 40], { during: () => app.eval(() => document.querySelector("kw-timeline").dataset.dragInfo ?? "") });
  assert.equal(info, "Loslassen: Note löschen");
  const notes = await app.eval((id) => T.st.snapshot.peek().project.tracks.find((t) => t.id === id).clips[0].source.notes.map((n) => n.pitch), id);
  assert.deepEqual(notes, [60]);
  assert.equal(await app.eval(() => T.st.snapshot.peek().undoLabel), "Note aus der Spur gezogen – gelöscht");
});

// ---------------------------------------------------------------- chords

const chordTrack = () => app.eval(() => T.st.snapshot.peek().project.tracks.find((t) => t.name === "Akkorde") ?? null);
const units = (t) => [...new Set(t.clips[0].source.notes.map((n) => n.chord ?? 0))].sort((a, b) => a - b);

async function addSuggestion() {
  const p = await app.eval(() => {
    const b = T.$(".hc-sugg .hc-pick");
    b.scrollIntoView({ block: "center" });
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await app.mouse("mouseMoved", p.x, p.y);
  for (const clickCount of [1, 2]) {
    await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", buttons: 1, clickCount });
    await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "left", buttons: 0, clickCount });
  }
  await sleep(300);
}

test("Harmony window live: chords go straight into the track as units; a chord clicked in the timeline is one unit", async () => {
  await app.reset();
  await app.eval(async () => {
    T.st.showPanel("harmonie");
    T.st.showPanel("spuren");
    await T.waitFor(() => T.$(".hc-sugg .hc-pick"), 10000);
  });
  // the harmony of the new (empty) project has arrived: only the starting tonic
  await app.waitFor(() => T.$$(".hc-chips .hc-chip").length === 1 && !T.$(".hc-chips .hc-chip.fixed"), { what: "nur die Tonika" });
  await sleep(400);
  await addSuggestion();
  await addSuggestion();
  const t = await app.waitFor(() => {
    const t = T.st.snapshot.peek().project.tracks.find((t) => t.name === "Akkorde");
    return t && new Set(t.clips[0].source.notes.map((n) => n.chord)).size === 3 ? t : null;
  }, { what: "drei Akkorde in der Spur" });
  assert.deepEqual(units(t), [1, 2, 3]);
  assert.equal(t.clips.length, 1);
  await app.waitFor(() => T.$$(".hc-chips .hc-chip[data-chord]").length === 3, { what: "Folge = Clip" });
  // click a note of the second chord: the whole chord is selected
  await app.eval((id) => {
    // zoomed out so that the bar we drag to stays inside the timeline (outside it would delete)
    T.st.viewport.value = { pxPerBeat: 40, scrollX: 0, scrollY: 0 };
    const t = T.st.snapshot.peek().project.tracks.find((x) => x.id === id);
    if (t.view !== "notes") return T.st.run({ type: "setTrack", trackId: id, patch: { view: "notes" } });
  }, t.id);
  await sleep(300);
  const second = t.clips[0].source.notes.filter((n) => n.chord === 2).sort((a, b) => b.pitch - a.pitch)[0];
  const geo = await noteGeo(app, t.id);
  const g = geoFns(geo);
  if (geo.lanes[second.pitch] == null) await app.eval((id, p) => T.pr.pitchViews.update((m) => ({ ...m, [id]: { low: p - 20, span: 30 } })), t.id, second.pitch);
  const g2 = geoFns(await noteGeo(app, t.id));
  await app.click(g2.X(second.startBeats + 0.5), g2.Y(second.pitch));
  const sel = await app.eval(() => T.pr.noteSel.peek()?.keys.length ?? 0);
  assert.equal(sel, t.clips[0].source.notes.filter((n) => n.chord === 2).length, "whole chord selected");
  void g;
  // the progression picked it too
  await app.waitFor(() => T.$(".hc-chip.cur")?.dataset.chord === "2", { what: "Akkord 2 in der Folge gewählt" });
  // dragging moves the whole chord by a bar
  await app.drag([g2.X(second.startBeats + 0.5), g2.Y(second.pitch)], [g2.X(second.startBeats + 0.5 + 8), g2.Y(second.pitch)], { steps: 10 });
  const moved = await chordTrack();
  const starts = [...new Set(moved.clips[0].source.notes.filter((n) => n.chord === 2).map((n) => n.startBeats))];
  assert.deepEqual(starts, [second.startBeats + 8], "all notes of the chord moved together");
});

test("no errors in the window", () => {
  assert.deepEqual(app.errors, []);
});
