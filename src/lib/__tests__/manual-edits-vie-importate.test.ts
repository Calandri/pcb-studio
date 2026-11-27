import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * POST /api/manual-edits {action: "imported_vias"}: le vie che un import ha scritto
 * (punti con via delle voci importato di pcb_routes), spostate di poco da un agente
 * col token personale di chi possiede il progetto (tm-4l-q1: 986 piste e 452 vie
 * tutte importate, tre da spostare di 0,01-0,02 mm per chiudere tre distanze
 * strette). Solo spostare, le piste che ci arrivano seguono, tutto o niente coi
 * controlli di un salvataggio, scritto nel log chi e cosa.
 *
 * La scheda e' compilata davvero, con il rame come lo scrive un import; i file sono
 * lo store vero, in memoria.
 */
const stato = vi.hoisted(() => ({
  sessione: false,
  utente: { userId: "u-niccolo", email: "niccolo@example.com" } as null | { userId: string; email: string },
  accesso: "edit" as "none" | "view" | "edit",
  proprietario: true,
  riga: null as null | { filesHash: string; circuitJson: unknown[]; summary: unknown; createdAt: string; engineVersion: number; base: null },
}));

vi.mock("@/lib/acl", () => ({
  requireProjectAccess: async () => ({ ok: stato.sessione, viewer: null }),
  accessoDaRichiesta: async () => false,
  currentViewer: async () => (stato.sessione ? stato.utente : null),
  projectAccess: async () => stato.accesso,
  canManageProject: async () => stato.proprietario,
}));
vi.mock("@/lib/api-tokens", () => ({ resolveApiToken: async (t: string) => (t === "pcbs_buono" ? stato.utente : null) }));
vi.mock("@/lib/project-store", async (originale) => {
  const vero = await originale<typeof import("@/lib/project-store")>();
  return {
    ...vero,
    projectExists: async () => true,
    getCompileCache: vi.fn(async () => stato.riga),
    getCompileMeta: vi.fn(async () => (stato.riga ? { filesHash: stato.riga.filesHash, createdAt: stato.riga.createdAt, engineVersion: 14, base: null } : null)),
  };
});

import { POST } from "@/app/api/manual-edits/route";
import { compileProject } from "@/lib/compile";
import { DESIGN_RULES_PATH } from "@/lib/design-rules";
import { emptyManualEdits, MANUAL_EDITS_PATH, parseManualEdits, serializeManualEdits } from "@/lib/manual-edits";
import { manualRouteKey, type ManualRoute, type ManualViaMove } from "@/lib/manual-routes";
import { filesHash, getProject, writeProjectFile } from "@/lib/project-store";
import { leggiRichiestaVieImportate, MAX_VIE_IMPORTATE } from "@/lib/vie-importate";

const regole = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ preset: "custom", rules: { minTraceWidthMm: 0.15, minClearanceMm: 0.15, pourClearanceMm: 0.2, autoPlaneVias: false, autoroute: false, ...extra } });
/** no copper in the files: every trace of this board is a hand route of manual-edits.json */
const MAIN = `export default () => (
  <board width="40mm" height="24mm">
    <net name="GND" />
    <net name="SIG" />
    <resistor name="R1" resistance="1k" footprint="0402" pcbX={-10} pcbY={0} />
    <resistor name="R2" resistance="1k" footprint="0402" pcbX={10} pcbY={0} />
    <resistor name="R3" resistance="1k" footprint="0402" pcbX={-10} pcbY={-6} />
    <trace from=".R1 > .pin1" to="net.GND" />
    <trace from=".R3 > .pin1" to="net.GND" />
    <trace from=".R1 > .pin2" to="net.SIG" />
    <trace from=".R2 > .pin1" to="net.SIG" />
    <trace from=".R3 > .pin2" to=".R2 > .pin2" />
  </board>
)
`;

type Punto = { x: number; y: number; layer: "top" | "bottom" };
const top = (x: number, y: number): Punto => ({ x, y, layer: "top" });
const bottom = (x: number, y: number): Punto => ({ x, y, layer: "bottom" });
/** a piece of the copper of a net, as an import writes it; a via is two points in one place on two layers, with its sizes */
const diRete = (net: string, points: Punto[], via = false, larghezza = 0.2): ManualRoute => ({
  connection: `net.${net}`,
  points,
  width: larghezza,
  net,
  importato: true,
  ...(via ? { viaDiameter: 0.6, viaHoleDiameter: 0.3 } : {}),
});
/** the ground: from R1.pin1 down the column of x = -12 to R3.pin1 */
const G = diRete("GND", [top(-10.51, 0), top(-12, 0), top(-12, -6), top(-10.51, -6)]);
/** the signal: on top from R1.pin2 to a via, under the board to a second via, on top again to R2.pin1 */
const S1 = diRete("SIG", [top(-9.49, 0), top(-5, 0)]);
const V1 = diRete("SIG", [top(-5, 0), bottom(-5, 0)], true);
const S2 = diRete("SIG", [bottom(-5, 0), bottom(5, 0)]);
const V2 = diRete("SIG", [bottom(5, 0), top(5, 0)], true);
const S3 = diRete("SIG", [top(5, 0), top(9.49, 0)]);
/** a branch of the signal that leaves the first via upward: a second trace that ends on it, on the same layer as S1 */
const S4 = diRete("SIG", [top(-5, 0), top(-5, 3)]);
/** a stub of ground 0.8 mm under the first via: nothing is joined to it, and a via pushed down onto it breaks the distance */
const N = diRete("GND", [top(-6.5, -0.9), top(-3.5, -0.9)]);
/** a lone via of the signal above the pad R1.pin1 (ground), its ring 0.48 mm from the copper of the pad */
const V3 = diRete("SIG", [top(-10.51, 1.1), bottom(-10.51, 1.1)], true);
/** another, 0.14 mm above the pad R2.pin2 (another net), under the 0.15 the project asks: the one a move of 0.02 closes */
const V4 = diRete("SIG", [top(10.51, 0.76), bottom(10.51, 0.76)], true);
/** drawn in Instrada, not imported: its two vias are not to be touched from here */
const D: ManualRoute = {
  connection: ".R3 > .pin2 to .R2 > .pin2",
  from: ".R3 > .pin2",
  to: ".R2 > .pin2",
  points: [top(-9.49, -6), top(-7, -6), bottom(-7, -6), bottom(-7, -8), bottom(12, -8), top(12, -8), top(12, 0), top(10.51, 0)],
  width: 0.2,
  id: ".R2 > .pin2 ~ .R3 > .pin2",
};
/** a via the person pasted in the viewer: not imported */
const INCOLLATA: ManualViaMove = { net: "GND", from: { x: 0, y: -10 }, to: { x: 0, y: -10 }, holeDiameter: 0.3, outerDiameter: 0.6, layers: ["top", "bottom"], aggiunta: true };

const NEL_FILE = [G, S1, V1, S2, V2, S3, S4, N, V3, V4, D];
const FILE = serializeManualEdits({ ...emptyManualEdits(), pcb_routes: NEL_FILE, pcb_vias: [INCOLLATA] });
const chiave = manualRouteKey;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let compilata: Awaited<ReturnType<typeof compileProject>>;
beforeAll(async () => {
  compilata = await compileProject({ "main.tsx": MAIN, [DESIGN_RULES_PATH]: regole(), [MANUAL_EDITS_PATH]: FILE });
}, 120_000);

let n = 0;
let P = "";
const prepara = async (rules: Record<string, unknown> = {}, file: string = FILE) => {
  Object.assign(stato, { sessione: false, utente: { userId: "u-niccolo", email: "niccolo@example.com" }, accesso: "edit", proprietario: true });
  P = `prova-vie-importate-${++n}`;
  await writeProjectFile(P, "main.tsx", MAIN);
  await writeProjectFile(P, DESIGN_RULES_PATH, regole(rules));
  await writeProjectFile(P, MANUAL_EDITS_PATH, file);
  stato.riga = { filesHash: filesHash(await getProject(P)), circuitJson: compilata.circuitJson as unknown[], summary: {}, createdAt: "2026-11-27T10:00:00.000Z", engineVersion: 14, base: null };
};
beforeEach(async () => {
  await prepara();
});

const chiama = (body: Record<string, unknown>, token: string | null = "pcbs_buono") =>
  POST(
    new Request("http://x/api/manual-edits", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ projectId: P, action: "imported_vias", ...body }),
    }),
  );
const sposta = (move: unknown[], token: string | null = "pcbs_buono") => chiama({ move }, token);
const via = (net: string, da: [number, number], a: [number, number]) => ({ net, from: { x: da[0], y: da[1] }, to: { x: a[0], y: a[1] } });
const testoDelFile = async () => (await getProject(P))[MANUAL_EDITS_PATH];
const nelFile = async () => parseManualEdits(await testoDelFile());
const nonScritto = async () => expect(await testoDelFile()).toBe(FILE);
const errore = async (r: Response, status: number): Promise<string> => {
  expect(r.status).toBe(status);
  return ((await r.json()) as { error: string }).error;
};


/** the same route with another path, and the gesture and the instant a move of this action writes on it */
const mossa = (route: ManualRoute, points: Punto[]): ManualRoute => ({ ...route, points, gesto: expect.stringMatching(/^token-\d{17}$/) as unknown as string, at: expect.stringMatching(ISO) as unknown as string });
/** what a move of the first via, 0.02 mm down, leaves of the four routes that stand on it */
const V1_GIU = {
  S1: mossa(S1, [top(-9.49, 0), top(-5.02, 0), top(-5, -0.02)]),
  V1: mossa(V1, [top(-5, -0.02), bottom(-5, -0.02)]),
  S2: mossa(S2, [bottom(-5, -0.02), bottom(-4.98, 0), bottom(5, 0)]),
  S4: mossa(S4, [top(-5, -0.02), top(-5, 3)]),
};

describe("le vie importate col token di chi possiede il progetto", () => {
  it("sposta la via e le piste che ci arrivano la seguono, su ogni strato, con le stesse larghezze; il resto del file e' identico", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const prima = await nelFile();
    const r = await sposta([via("SIG", [-5, 0], [-5, -0.02])]);
    expect(r.status).toBe(200);
    const corpo = (await r.json()) as { ok: boolean; moved: unknown[]; rewritten: Array<{ net: string; key: { before: string; after: string }; removed: unknown[]; added: unknown[] }>; counts: { routes: number } };
    expect(corpo.ok).toBe(true);
    expect(corpo.moved).toEqual([{ net: "SIG", from: { x: -5, y: 0 }, to: { x: -5, y: -0.02 }, entries: 4 }]);
    // the four entries, each by its key before and after, and only the points that changed
    expect(corpo.rewritten.map((v) => v.key.before).sort()).toEqual([S1, V1, S2, S4].map(chiave).sort());
    expect(corpo.rewritten.find((v) => v.key.before === chiave(V1))).toMatchObject({
      net: "SIG",
      removed: [{ x: -5, y: 0, layer: "top" }, { x: -5, y: 0, layer: "bottom" }],
      added: [{ x: -5, y: -0.02, layer: "top" }, { x: -5, y: -0.02, layer: "bottom" }],
    });
    expect(corpo.counts.routes).toBe(NEL_FILE.length);

    // the file: the four in their place with their new path, nothing else of the list touched, nothing else of the file
    const edits = await nelFile();
    expect(edits.pcb_routes).toEqual([G, V1_GIU.S1, V1_GIU.V1, V1_GIU.S2, V2, S3, V1_GIU.S4, N, V3, V4, D]);
    expect({ ...edits, pcb_routes: [], board_base: undefined }).toEqual({ ...prima, pcb_routes: [], board_base: undefined });
    // not a correction of anything, the same width and the same via sizes, still imported
    for (const route of edits.pcb_routes) {
      expect(route).not.toHaveProperty("replaces");
      expect(route.width).toBe(0.2);
    }
    expect(edits.pcb_routes[2]).toMatchObject({ viaDiameter: 0.6, viaHoleDiameter: 0.3, net: "SIG", importato: true });
    // the same gesture on the four, and the old keys are gone
    expect(new Set([1, 2, 3, 6].map((i) => edits.pcb_routes[i].gesto)).size).toBe(1);
    for (const k of [S1, V1, S2, S4].map(chiave)) expect(edits.pcb_routes.map(chiave)).not.toContain(k);

    // in the function log: who, what, every entry before and after; and no token
    const riga = log.mock.calls.flat().join(" ");
    expect(riga).toMatch(/vie importate da niccolo@example\.com \(token\): spostate 1 \[SIG\(-5, 0\)->\(-5, -0\.02\)\], voci riscritte 4 \[/);
    expect(riga).toContain(
      `${chiave(V1)} -> ${chiave({ ...V1, points: V1_GIU.V1.points })} (-2 +2 punti: -[(-5, 0)top (-5, 0)bottom] +[(-5, -0.02)top (-5, -0.02)bottom])`,
    );
    expect(riga).not.toContain("pcbs_buono");
    log.mockRestore();

    // the board of the new file: one hole, where the via was put, and the signal is still one piece of copper
    const nuova = await compileProject({ ...(await getProject(P)) });
    const vie = (nuova.circuitJson as Array<Record<string, unknown>>).filter((e) => e.type === "pcb_via").map((v) => `${v.x};${v.y} ${v.outer_diameter}/${v.hole_diameter}`).sort();
    // the two others of the board (the pasted one and the ones drawn in Instrada) where they were
    expect(vie).toEqual(["-10.51;1.1 0.6/0.3", "-5;-0.02 0.6/0.3", "-7;-6 0.6/0.3", "0;-10 0.6/0.3", "10.51;0.76 0.6/0.3", "12;-8 0.6/0.3", "5;0 0.6/0.3"]);
    expect(nuova.summary.unroutedConnections).toEqual([]);
  }, 120_000);

  it("due vie su una stessa pista in una richiesta: la pista e' riscritta una volta sola, con tutti e due i capi", async () => {
    const r = await sposta([via("SIG", [-5, 0], [-5, -0.02]), via("SIG", [5, 0], [5, 0.02])]);
    expect(r.status).toBe(200);
    const edits = await nelFile();
    const S3_SU = mossa(S3, [top(5, 0.02), top(5.02, 0), top(9.49, 0)]);
    const V2_SU = mossa(V2, [bottom(5, 0.02), top(5, 0.02)]);
    const S2_DUE = mossa(S2, [bottom(-5, -0.02), bottom(-4.98, 0), bottom(4.98, 0), bottom(5, 0.02)]);
    expect(edits.pcb_routes).toEqual([G, V1_GIU.S1, V1_GIU.V1, S2_DUE, V2_SU, S3_SU, V1_GIU.S4, N, V3, V4, D]);
    expect(((await r.json()) as { moved: Array<{ entries: number }> }).moved.map((m) => m.entries)).toEqual([4, 3]);
    const nuova = await compileProject({ ...(await getProject(P)) });
    expect(nuova.summary.unroutedConnections).toEqual([]);
  }, 120_000);

  it("una via dentro il percorso di una pista importata (un cambio di strato, non una voce sua) si sposta col suo percorso", async () => {
    // the first stretches of the signal as one entry: top to the via, bottom from it; the via is the point where it changes layer
    const T = diRete("SIG", [top(-9.49, 0), top(-5, 0), bottom(-5, 0), bottom(5, 0)], true);
    const file = serializeManualEdits({ ...emptyManualEdits(), pcb_routes: [G, T, V2, S3] });
    await prepara({}, file);
    const r = await sposta([via("SIG", [-5, 0], [-5, -0.02])]);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { moved: Array<{ entries: number }> }).moved[0].entries).toBe(1);
    expect((await nelFile()).pcb_routes).toEqual([
      G,
      mossa(T, [top(-9.49, 0), top(-5.02, 0), top(-5, -0.02), bottom(-5, -0.02), bottom(-4.98, 0), bottom(5, 0)]),
      V2,
      S3,
    ]);
  }, 120_000);

  it("una via si trova per rete e posto, con la tolleranza di 1e-4 mm come le incollate", async () => {
    expect((await sposta([via("SIG", [-5.00009, 0.00009], [-5, -0.02])])).status).toBe(200);
    await prepara();
    expect((await sposta([via("SIG", [-5.0002, 0], [-5, -0.02])])).status).toBe(404);
    await nonScritto();
  });

  it("chiude una distanza stretta: la via a 0.14 mm dalla piazzola, spostata di 0.02, sta a 0.16 e la scheda non ne ha piu' di rotte", async () => {
    const prima = await compileProject({ ...(await getProject(P)) });
    const rotte = (c: { summary: { drcViolations: Array<{ rule: string }> } }) => c.summary.drcViolations.filter((v) => v.rule === "pad_clearance").length;
    expect(rotte(prima)).toBe(1);
    const r = await sposta([via("SIG", [10.51, 0.76], [10.51, 0.78])]);
    expect(r.status).toBe(200);
    expect((await nelFile()).pcb_routes[9]).toEqual(mossa(V4, [top(10.51, 0.78), bottom(10.51, 0.78)]));
    expect(rotte(await compileProject({ ...(await getProject(P)) }))).toBe(0);
  }, 120_000);

  it("piu' vie lontane fra loro, nella stessa richiesta: si muovono tutte", async () => {
    const r = await sposta([via("SIG", [-5, 0], [-5, -0.02]), via("SIG", [10.51, 0.76], [10.51, 0.78])]);
    expect(r.status).toBe(200);
    const edits = await nelFile();
    expect(edits.pcb_routes[2]).toEqual(V1_GIU.V1);
    expect(edits.pcb_routes[9]).toEqual(mossa(V4, [top(10.51, 0.78), bottom(10.51, 0.78)]));
  }, 120_000);
});

describe("la via non si trova, o non e' una via importata: niente scritto, e si dice perche'", () => {
  it("una via che non c'e' (altro posto, altra rete): 404 e il file non cambia", async () => {
    expect(await errore(await sposta([via("SIG", [-5, 0.5], [-5, 0.52])]), 404)).toMatch(/nessuna via importata di rete SIG in \(-5, 0\.5\)/);
    expect(await errore(await sposta([via("GND", [-5, 0], [-5, -0.02])]), 404)).toMatch(/li' c'e' una via importata, ma e' della rete SIG/);
    await nonScritto();
  });

  it("una via incollata dalla persona e' rifiutata da questa azione, e dice quale azione la sposta", async () => {
    expect(await errore(await sposta([via("GND", [0, -10], [0, -9.98])]), 404)).toMatch(/via incollata.*pasted_vias/);
    await nonScritto();
  });

  it("una via di una pista disegnata a mano (non importata) e una via dei file non si toccano", async () => {
    expect(await errore(await sposta([via("SIG", [-7, -6], [-7, -5.98])]), 404)).toMatch(/disegnata a mano, non importata/);
    const DEI_FILE: ManualViaMove = { net: "GND", from: { x: 0, y: -6 }, to: { x: 0, y: -5 }, holeDiameter: 0.3, outerDiameter: 0.6, layers: ["top", "bottom"] };
    const file = serializeManualEdits({ ...emptyManualEdits(), pcb_routes: NEL_FILE, pcb_vias: [DEI_FILE] });
    await prepara({}, file);
    expect(await errore(await sposta([via("GND", [0, -5], [0, -4.98])]), 404)).toMatch(/via dei file del progetto, non importata/);
    expect(await testoDelFile()).toBe(file);
  });

  it("due vie nello stesso posto: ambigua, niente scritto, e dice quali voci", async () => {
    // a longer route that changes layer at the same place: another entry, another key
    const V1_DOPPIA = diRete("SIG", [top(-5, -1), top(-5, 0), bottom(-5, 0)], true);
    const file = serializeManualEdits({ ...emptyManualEdits(), pcb_routes: [...NEL_FILE, V1_DOPPIA], pcb_vias: [INCOLLATA] });
    await prepara({}, file);
    const e = await errore(await sposta([via("SIG", [-5, 0], [-5, -0.02])]), 409);
    expect(e).toMatch(/ce ne sono 2 nello stesso posto \(voci 2 e 11 di pcb_routes\)/);
    expect(await testoDelFile()).toBe(file);
  });

  it("una richiesta di piu' vie con una sbagliata non scrive niente, nemmeno le buone", async () => {
    const e = await errore(await sposta([via("SIG", [-5, 0], [-5, -0.02]), via("SIG", [5, 0.5], [5, 0.52])]), 404);
    expect(e).toMatch(/SIG in \(5, 0\.5\)/);
    await nonScritto();
  });

  it("senza scheda compilata non si sposta niente: serve per misurare le distanze", async () => {
    stato.riga = null;
    expect(await errore(await sposta([via("SIG", [-5, 0], [-5, -0.02])]), 409)).toMatch(/compila prima/);
    await nonScritto();
  });

  it("una pista dei file che arriva sulla via non puo' seguirla: rifiutata, niente scritto", async () => {
    const MAIN_FILE = `export default () => (
  <board width="40mm" height="24mm">
    <net name="SIG" />
    <resistor name="R1" resistance="1k" footprint="0402" pcbX={-10} pcbY={0} />
    <resistor name="R2" resistance="1k" footprint="0402" pcbX={10} pcbY={0} />
    <trace from=".R1 > .pin2" to="net.SIG" />
    <trace from=".R2 > .pin1" to="net.SIG" />
    <trace from=".R1 > .pin2" to=".R2 > .pin1" pcbPath={[{ x: 10, y: 0 }]} />
  </board>
)
`;
    // the via is imported, the trace that turns at the same place is copper of the files (a <trace pcbPath>)
    const file = serializeManualEdits({ ...emptyManualEdits(), pcb_routes: [diRete("SIG", [top(0, 0), bottom(0, 0)], true)] });
    const files = { "main.tsx": MAIN_FILE, [DESIGN_RULES_PATH]: regole(), [MANUAL_EDITS_PATH]: file };
    const c = await compileProject(files);
    P = "prova-vie-importate-dei-file";
    for (const [path, testo] of Object.entries(files)) await writeProjectFile(P, path, testo);
    stato.riga = { filesHash: filesHash(await getProject(P)), circuitJson: c.circuitJson as unknown[], summary: {}, createdAt: "2026-11-27T10:00:00.000Z", engineVersion: 14, base: null };
    expect(await errore(await sposta([via("SIG", [0, 0], [0, 0.02])]), 409)).toMatch(/non e' rame a mano.*non puo' seguirla/);
    expect(await testoDelFile()).toBe(file);
  }, 120_000);
});

describe("una distanza rotta: niente scritto, e dice quale via, contro cosa e di quanto", () => {
  it("la via spinta sulla pista di un'altra rete (0.1 mm dove ne servono 0.2): bloccata come nel visore", async () => {
    const e = await errore(await sposta([via("SIG", [-5, 0], [-5, -0.4])]), 409);
    expect(e).toMatch(/^la via SIG in \(-5, 0\) verso \(-5, -0\.4\): bloccato dalla pista GND: a 0\.1 mm, ne servono 0\.2 mm \(vicino a \(-5, -0\.9\) su top\)\./);
    expect(e).toMatch(/Niente scritto/);
    await nonScritto();
  });

  it("la striscia di maschera fra la via e l'apertura della piazzola (che il visore non guarda): rifiutata dal controllo del salvataggio", async () => {
    // 0.48 mm from the copper of the pad R1.pin1 it holds the 0.3 mm the project asks from the opening; at 0.21 it holds the 0.2 of the copper and not the 0.3 of the mask
    await prepara({ minViaToPadOpeningMm: 0.3 });
    const e = await errore(await sposta([via("SIG", [-10.51, 1.1], [-10.51, 0.83])]), 409);
    expect(e).toMatch(/^spostamento rifiutato, niente scritto: la via SIG in \(-10\.51, 1\.1\) verso \(-10\.51, 0\.83\): dopo la mossa c'e' una distanza rotta che prima li' non c'era: /);
    // against what and by how much: the opening of the pad by its part and pin, the strip there is and the one asked
    expect(e).toMatch(/corona a 0\.\d{3}mm dall'apertura di R1\.pin1 \(GND, top\) < min 0\.3mm/);
    await nonScritto();
    // the same move with the strip the project says it needs, the default 0.05: it goes
    await prepara();
    expect((await sposta([via("SIG", [-10.51, 1.1], [-10.51, 0.83])])).status).toBe(200);
  });

  it("una distanza stretta solo ridotta, non chiusa (0.14 -> 0.145 dove ne servono 0.15): rifiutata, niente scritto, e dice di quanto", async () => {
    const e = await errore(await sposta([via("SIG", [10.51, 0.76], [10.51, 0.765])]), 409);
    expect(e).toMatch(/^spostamento rifiutato, niente scritto: la via SIG in \(10\.51, 0\.76\) verso \(10\.51, 0\.765\): /);
    expect(e).toMatch(/0\.145mm < min 0\.15mm/);
    expect(e).toMatch(/va chiusa del tutto/);
    await nonScritto();
  });

  it("un tratto che arriva alla via non a 0, 45 o 90 gradi: la via non si sposta, e dice quale pista", async () => {
    // the branch of the signal leaves the first via at an angle of no house rule, as another CAD may draw it
    const STORTA = diRete("SIG", [top(-5, 0), top(-4.3, 2.9)]);
    const file = serializeManualEdits({ ...emptyManualEdits(), pcb_routes: [G, S1, V1, S2, V2, S3, STORTA], pcb_vias: [] });
    await prepara({}, file);
    const e = await errore(await sposta([via("SIG", [-5, 0], [-5, -0.02])]), 409);
    expect(e).toMatch(/la via SIG in \(-5, 0\) verso \(-5, -0\.02\): bloccato: la pista SIG ha un tratto che non e' a 0, 45 o 90 gradi/);
    expect(await testoDelFile()).toBe(file);
  });

  it("con piu' vie nella richiesta dice quella che rompe, e non scrive le altre", async () => {
    await prepara({ minViaToPadOpeningMm: 0.3 });
    const e = await errore(await sposta([via("SIG", [-5, 0], [-5, -0.02]), via("SIG", [-10.51, 1.1], [-10.51, 0.83])]), 409);
    expect(e).toMatch(/la via SIG in \(-10\.51, 1\.1\) verso \(-10\.51, 0\.83\)/);
    await nonScritto();
  });
});

describe("chi puo'", () => {
  it("solo chi possiede il progetto, col token valido, e il permesso di modifica", async () => {
    const mossaGiusta = [via("SIG", [-5, 0], [-5, -0.02])];
    stato.proprietario = false;
    expect((await sposta(mossaGiusta)).status).toBe(403);
    stato.proprietario = true;
    expect((await sposta(mossaGiusta, "pcbs_falso")).status).toBe(403);
    stato.accesso = "view";
    expect((await sposta(mossaGiusta)).status).toBe(403);
    // senza token e senza sessione
    stato.accesso = "edit";
    expect((await sposta(mossaGiusta, null)).status).toBe(403);
    await nonScritto();
    // la sessione del browser con il permesso di modifica puo', anche senza essere proprietaria
    Object.assign(stato, { sessione: true, proprietario: false });
    expect((await sposta(mossaGiusta, null)).status).toBe(200);
  }, 120_000);

  it("col token nessun altro pezzo del file si apre: copper, set, place e release restano chiusi", async () => {
    for (const body of [
      { action: "copper", gesto: "g", vias: [{ net: "SIG", from: { x: -5, y: 0 }, to: { x: -5, y: -0.02 }, holeDiameter: 0.3, outerDiameter: 0.6, layers: ["top", "bottom"] }] },
      { action: "copper", gesto: "g", riscritte: [{ chiave: chiave(V1), points: [top(-5, -0.02), bottom(-5, -0.02)] }] },
      { action: "set", edits: emptyManualEdits() },
      { action: "place", placements: [{ name: "R1", x: 1, y: 1 }] },
      { action: "release", scope: "all", name: null },
      { action: "routes", add: [] },
    ]) {
      const q = await POST(new Request("http://x/api/manual-edits", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer pcbs_buono" }, body: JSON.stringify({ projectId: P, ...body }) }));
      expect(q.status, JSON.stringify(body)).toBe(403);
    }
    await nonScritto();
  });
});

describe("la richiesta, letta", () => {
  const una = (extra: Record<string, unknown> = {}) => ({ net: "SIG", from: { x: -5, y: 0 }, to: { x: -5, y: -0.02 }, ...extra });
  it("rifiuta coordinate non finite o non numeri, reti che non sono nomi, doppi, liste vuote o troppo lunghe", () => {
    expect(leggiRichiestaVieImportate({})).toMatch(/move e' una lista/);
    expect(leggiRichiestaVieImportate({ move: [] })).toMatch(/nessuna via/);
    expect(leggiRichiestaVieImportate({ move: "SIG" })).toMatch(/move e' una lista/);
    expect(leggiRichiestaVieImportate({ move: [null] })).toMatch(/non e' una via/);
    expect(leggiRichiestaVieImportate({ move: [una({ net: "GND; DROP" })] })).toMatch(/nome/);
    expect(leggiRichiestaVieImportate({ move: [una({ net: "A".repeat(201) })] })).toMatch(/nome/);
    expect(leggiRichiestaVieImportate({ move: [una({ net: 7 })] })).toMatch(/nome/);
    expect(leggiRichiestaVieImportate({ move: [una({ from: { x: "6", y: 0 } })] })).toMatch(/from e to/);
    expect(leggiRichiestaVieImportate({ move: [una({ to: { x: Number.NaN, y: 0 } })] })).toMatch(/from e to/);
    expect(leggiRichiestaVieImportate({ move: [una({ to: { x: Infinity, y: 0 } })] })).toMatch(/from e to/);
    expect(leggiRichiestaVieImportate({ move: [una({ to: { x: 1e9, y: 0 } })] })).toMatch(/from e to/);
    expect(leggiRichiestaVieImportate({ move: [una({ to: { x: -5, y: 0 } })] })).toMatch(/stesso posto/);
    expect(leggiRichiestaVieImportate({ move: [una(), una()] })).toMatch(/due volte/);
    expect(leggiRichiestaVieImportate({ move: Array.from({ length: MAX_VIE_IMPORTATE + 1 }, (_, i) => una({ from: { x: i, y: 0 }, to: { x: i, y: 0.01 } })) })).toMatch(/troppe/);
    expect(leggiRichiestaVieImportate({ move: [una(), una({ net: "GND" })] })).toMatch(/due volte|altra via/);
    expect(leggiRichiestaVieImportate({ move: [una(), { net: "GND", from: { x: -5, y: -0.02 }, to: { x: -5, y: -0.04 } }] })).toMatch(/anche di un'altra via/);
    expect(leggiRichiestaVieImportate({ move: [una()] })).toEqual({ sposta: [{ net: "SIG", from: { x: -5, y: 0 }, to: { x: -5, y: -0.02 } }] });
    expect(leggiRichiestaVieImportate({ move: Array.from({ length: MAX_VIE_IMPORTATE }, (_, i) => una({ from: { x: i, y: 0 }, to: { x: i, y: 0.01 } })) })).toMatchObject({ sposta: expect.any(Array) });
  });

  it("al massimo mezzo millimetro per via, sulla griglia del micron", () => {
    expect(leggiRichiestaVieImportate({ move: [una({ to: { x: -5, y: -0.5 } })] })).toMatchObject({ sposta: expect.any(Array) });
    expect(leggiRichiestaVieImportate({ move: [una({ to: { x: -5, y: -0.501 } })] })).toMatch(/troppi \(massimo 0\.5 mm per via\).*non un reinstradamento/);
    expect(leggiRichiestaVieImportate({ move: [una({ to: { x: -4.6, y: -0.4 } })] })).toMatch(/troppi/);
    expect(leggiRichiestaVieImportate({ move: [una({ to: { x: -5, y: -0.0205 } })] })).toMatch(/griglia di 0\.001 mm/);
    expect(leggiRichiestaVieImportate({ move: [una({ to: { x: -5, y: -0.021 } })] })).toMatchObject({ sposta: expect.any(Array) });
  });

  it("solo spostare: una misura, uno strato o un'altra lista sono rifiutati, non letti di nascosto", () => {
    expect(leggiRichiestaVieImportate({ move: [una({ outerDiameter: 0.8 })] })).toMatch(/solo net, from e to \(in piu': outerDiameter\)/);
    expect(leggiRichiestaVieImportate({ move: [una({ layers: ["top", "bottom"], holeDiameter: 0.2 })] })).toMatch(/in piu': layers, holeDiameter/);
    expect(leggiRichiestaVieImportate({ move: [una({ aggiunta: true })] })).toMatch(/in piu': aggiunta/);
    expect(leggiRichiestaVieImportate({ move: [una({ to: { x: -5, y: -0.02, layer: "bottom" } })] })).toMatch(/from e to .* e nient'altro/);
    expect(leggiRichiestaVieImportate({ move: [una({ from: { x: -5, y: 0, outerDiameter: 0.8 } })] })).toMatch(/from e to .* e nient'altro/);
    expect(leggiRichiestaVieImportate({ move: [una()], unpaste: [{ net: "GND", x: 0, y: 0 }] })).toMatch(/solo projectId, action e move \(in piu': unpaste\)/);
    expect(leggiRichiestaVieImportate({ move: [una()], projectId: "p", action: "imported_vias" })).toMatchObject({ sposta: expect.any(Array) });
  });

  it("la richiesta sbagliata arriva a 400 dall'azione, anche col token giusto", async () => {
    expect(await errore(await chiama({ move: [{ ...via("SIG", [-5, 0], [-5, -0.6]) }] }), 400)).toMatch(/troppi/);
    expect(await errore(await chiama({ move: [{ ...via("SIG", [-5, 0], [-5, -0.02]), outerDiameter: 0.8 }] }), 400)).toMatch(/in piu': outerDiameter/);
    // one via more than a request may carry, the first of them a good one
    const troppe = [via("SIG", [-5, 0], [-5, -0.02]), ...Array.from({ length: MAX_VIE_IMPORTATE }, (_, i) => via("SIG", [20 + i, 5], [20 + i, 5.01]))];
    expect(await errore(await sposta(troppe), 400)).toMatch(/troppe vie in una richiesta \(massimo 20\)/);
    await nonScritto();
  });

  it("senza il progetto nominato non si cerca nemmeno chi e': 400, mai il progetto di riserva", async () => {
    for (const projectId of [undefined, "", 7, "p".repeat(121)]) {
      const r = await POST(
        new Request("http://x/api/manual-edits", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer pcbs_buono" },
          body: JSON.stringify({ projectId, action: "imported_vias", move: [via("SIG", [-5, 0], [-5, -0.02])] }),
        }),
      );
      expect(await errore(r, 400)).toMatch(/projectId/);
    }
    await nonScritto();
  });
});
