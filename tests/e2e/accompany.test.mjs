// Chords for a melody in the desktop app: the Harmony window shows the key of a melody track and
// writes chords that carry it into the chord track as units ("Chords for the melody"); for the
// picked chord "Fits the melody here" lists what carries the melody there and a double-click
// swaps it in place. The agent does the same over MCP (analyze_melody, harmonize_melody).
import { before, after } from "node:test";
import assert from "node:assert/strict";
import { startApp, makeTest, sleep } from "./harness.mjs";

let app;
const test = makeTest(() => app);
before(async () => {
  app = await startApp();
});
after(async () => {
  await app?.close();
});

/** "Alle meine Entchen" in C major, one bar = four beats. */
const ENTCHEN = [
  [60, 0.5], [62, 0.5], [64, 0.5], [65, 0.5], [67, 1], [67, 1],
  [69, 0.5], [69, 0.5], [69, 0.5], [69, 0.5], [67, 2],
  [69, 0.5], [69, 0.5], [69, 0.5], [69, 0.5], [67, 2],
  [65, 0.5], [65, 0.5], [65, 0.5], [65, 0.5], [64, 1], [64, 1],
  [62, 0.5], [62, 0.5], [62, 0.5], [62, 0.5], [60, 2],
];

async function dblclick(x, y) {
  await app.mouse("mouseMoved", x, y);
  for (const clickCount of [1, 2]) {
    await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount });
    await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount });
  }
  await sleep(250);
}

/** A new project with the melody on a track "Melodie"; returns its id. */
async function melodyProject() {
  await app.reset();
  return app.eval(async (line) => {
    let at = 0;
    const notes = line.map(([pitch, len]) => {
      const n = { pitch, startBeats: at, lengthBeats: len, velocity: 96 };
      at += len;
      return n;
    });
    await T.st.run({ type: "addTrack", track: { id: 0, name: "Melodie", kind: "instrument", clips: [{ id: 0, name: "Entchen", startBeats: 0, source: { type: "notes", lengthBeats: 20, notes } }] } });
    return T.st.snapshot.peek().project.tracks.find((t) => t.name === "Melodie").id;
  }, ENTCHEN);
}

const chordUnits = () => app.eval(() => {
  const t = T.st.snapshot.peek().project.tracks.find((x) => x.name === "Akkorde" || x.name === "Chords");
  return t ? new Set(t.clips.flatMap((c) => c.source.notes.map((n) => `${c.id}:${n.chord ?? 0}`))).size : 0;
});
const progression = () => app.eval(() => T.$$(".hc-sketch .hc-chips .hc-chip:not(.cand)").map((c) => ({ name: c.querySelector("b").textContent, roman: c.querySelector("span").textContent, cur: c.classList.contains("cur"), chord: Number(c.dataset.chord ?? 0) })));

test("Harmony window: the melody's key, chords for it as units, swapped where they fit", async () => {
  await melodyProject();
  await app.eval(() => T.st.showPanel("harmonie"));
  const key = await app.waitFor(() => T.$(".hc-melody .hc-mel-keys .hc-mkey")?.textContent ?? null, { what: "Tonart der Melodie", timeout: 10000 });
  assert.match(key, /^C-Dur\d+ %$/);
  await app.clickOn(".hc-accompany");
  await app.waitFor(() => {
    const t = T.st.snapshot.peek().project.tracks.find((x) => x.name === "Akkorde" || x.name === "Chords");
    return t && new Set(t.clips[0]?.source.notes.map((n) => n.chord)).size === 5;
  }, { what: "fünf Akkorde", timeout: 10000 });
  assert.equal(await app.eval(() => T.st.snapshot.peek().undoLabel), "5 Akkorde schreiben");
  const prog = await app.waitFor(() => {
    const p = T.$$(".hc-sketch .hc-chips .hc-chip:not(.cand)");
    return p.length === 5 && p.every((c) => c.dataset.chord) ? p.map((c) => c.querySelector("span").textContent) : null;
  }, { what: "Folge = Begleitung" });
  assert.equal(prog[0], "I");
  assert.equal(prog[4], "I");
  // the second chord picked, a chord that fits the melody there double-clicked: swapped in place
  await app.clickOn(".hc-sketch .hc-chips .hc-chip[data-chord='2']");
  await app.waitFor(() => T.$$(".hc-sketch .hc-chips .hc-chip:not(.cand)")[1]?.classList.contains("cur"), { what: "Akkord 2 gewählt" });
  const now = (await progression())[1].name;
  const other = await app.waitFor((now) => {
    const f = T.$$(".hc-mel-fit .hc-fit").find((x) => !x.classList.contains("on") && x.querySelector("b").textContent !== now);
    if (!f) return null;
    f.setAttribute("data-e2e", "fit");
    return f.querySelector("b").textContent;
  }, { what: "passender Akkord", timeout: 10000 }, now);
  const c = await app.center("[data-e2e=fit]");
  await dblclick(c.x, c.y);
  await app.waitFor((other) => T.$$(".hc-sketch .hc-chips .hc-chip:not(.cand)")[1]?.querySelector("b").textContent === other, { what: "getauscht" }, other);
  assert.equal(await app.eval(() => T.st.snapshot.peek().undoLabel), `Akkord durch ${other} ersetzt`);
  assert.equal(await chordUnits(), 5);
});

test("Agent: analyze_melody finds the key, harmonize_melody writes chords for it", async () => {
  const mel = await melodyProject();
  const k = await app.mcp("analyze_melody", { trackId: mel });
  assert.equal(k.tonarten[0].tonart, "C-Dur", JSON.stringify(k));
  assert.equal(k.tonartfremd.anzahl, 0);
  const w = await app.mcp("harmonize_melody", { trackId: mel, style: "pop", beatsPerChord: 2 });
  assert.equal(w.ok, true);
  assert.notEqual(w.trackId, mel);
  assert.equal(w.chordIds.length, 10);
  assert.equal(w.akkorde[0].stufe, "I");
  assert.equal(w.akkorde.at(-1).stufe, "I");
  await app.waitFor(() => T.st.snapshot.peek().project.tracks.some((t) => t.name === "Akkorde" || t.name === "Chords"), { what: "Akkordspur" });
  assert.equal(await chordUnits(), 10);
});
