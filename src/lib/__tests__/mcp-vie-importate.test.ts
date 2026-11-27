import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Lo strumento MCP move_imported_vias chiamato come lo chiama un client: un
 * tools/call col token personale. Sposta di poco solo le vie importate, solo per
 * chi possiede il progetto, solo con la scheda salvata davanti. Database fuori:
 * token e regola di accesso sono finti; i file e la scheda compilata (vera) sono
 * in memoria.
 */
const stato = vi.hoisted(() => ({
  proprietario: true,
  riga: null as null | { filesHash: string; circuitJson: unknown[]; summary: unknown; createdAt: string; engineVersion: number; base: null },
}));
vi.mock("@/lib/api-tokens", () => ({ resolveApiToken: vi.fn(async () => ({ userId: "u1", email: "u1@example.com" })) }));
vi.mock("@/lib/acl", () => ({
  projectAccess: vi.fn(async () => "edit"),
  canManageProject: vi.fn(async () => stato.proprietario),
  claimProject: vi.fn(async () => {}),
  listAccessibleProjects: vi.fn(async () => []),
  requireProjectAccess: vi.fn(async () => ({ viewer: null, ok: true })),
}));
vi.mock("@/lib/activity-store", () => ({
  COMPILE_START: "compila la scheda",
  logActivity: vi.fn(async () => {}),
  recordTool: vi.fn(async (_p: string, _a: string, _t: string, _d: string, run: () => Promise<unknown>) => run()),
  readCompileRun: vi.fn(async () => null),
}));
vi.mock("@/lib/project-store", async (originale) => {
  const vero = await originale<typeof import("@/lib/project-store")>();
  return {
    ...vero,
    projectExists: vi.fn(async () => true),
    getCompileCache: vi.fn(async () => stato.riga),
    getCompileMeta: vi.fn(async () => (stato.riga ? { filesHash: stato.riga.filesHash, createdAt: stato.riga.createdAt, engineVersion: 14, base: null } : null)),
  };
});

const { POST } = await import("@/app/api/mcp/[transport]/route");
const { compileProject } = await import("@/lib/compile");
const { DESIGN_RULES_PATH } = await import("@/lib/design-rules");
const { emptyManualEdits, MANUAL_EDITS_PATH, parseManualEdits, serializeManualEdits } = await import("@/lib/manual-edits");
const { filesHash, getProject, writeProjectFile } = await import("@/lib/project-store");

async function chiama(method: string, params: Record<string, unknown>): Promise<{ isError: boolean; testo: string; risultato: unknown }> {
  const r = await POST(
    new Request("http://localhost/api/mcp/mcp", {
      method: "POST",
      headers: { authorization: "Bearer pcbs_prova", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  const corpo = await r.text();
  const riga = corpo.split("\n").find((l) => l.startsWith("data: ")) ?? corpo;
  const msg = JSON.parse(riga.replace(/^data: /, "")) as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { message: string } };
  if (msg.error) return { isError: true, testo: msg.error.message, risultato: msg };
  if (!msg.result) throw new Error(`nessun risultato: ${corpo.slice(0, 400)}`);
  return { isError: msg.result.isError === true, testo: msg.result.content?.[0]?.text ?? "", risultato: msg.result };
}
const strumento = (args: Record<string, unknown>) => chiama("tools/call", { name: "move_imported_vias", arguments: args });

const MAIN = `export default () => (
  <board width="40mm" height="24mm">
    <net name="SIG" />
    <resistor name="R1" resistance="1k" footprint="0402" pcbX={-10} pcbY={0} />
    <resistor name="R2" resistance="1k" footprint="0402" pcbX={10} pcbY={0} />
    <trace from=".R1 > .pin2" to="net.SIG" />
    <trace from=".R2 > .pin1" to="net.SIG" />
  </board>
)
`;
const REGOLE = JSON.stringify({ preset: "custom", rules: { minTraceWidthMm: 0.15, minClearanceMm: 0.15, pourClearanceMm: 0.2, autoPlaneVias: false, autoroute: false } });
type Punto = { x: number; y: number; layer: "top" | "bottom" };
const top = (x: number, y: number): Punto => ({ x, y, layer: "top" });
const bottom = (x: number, y: number): Punto => ({ x, y, layer: "bottom" });
const route = (points: Punto[], via = false) => ({ connection: "net.SIG", points, width: 0.2, net: "SIG", importato: true as const, ...(via ? { viaDiameter: 0.6, viaHoleDiameter: 0.3 } : {}) });
/** the signal of R1.pin2 to R2.pin1 under the board, through two vias */
const NEL_FILE = [route([top(-9.49, 0), top(-5, 0)]), route([top(-5, 0), bottom(-5, 0)], true), route([bottom(-5, 0), bottom(5, 0)]), route([bottom(5, 0), top(5, 0)], true), route([top(5, 0), top(9.49, 0)])];
const FILE = serializeManualEdits({ ...emptyManualEdits(), pcb_routes: NEL_FILE });
const FILES: Record<string, string> = { "main.tsx": MAIN, [DESIGN_RULES_PATH]: REGOLE, [MANUAL_EDITS_PATH]: FILE };

let compilata: Awaited<ReturnType<typeof compileProject>>;
beforeAll(async () => {
  compilata = await compileProject(FILES);
}, 120_000);

let n = 0;
let P = "";
beforeEach(async () => {
  stato.proprietario = true;
  P = `prova-mcp-vie-importate-${++n}`;
  for (const [path, testo] of Object.entries(FILES)) await writeProjectFile(P, path, testo);
  stato.riga = { filesHash: filesHash(await getProject(P)), circuitJson: compilata.circuitJson as unknown[], summary: {}, createdAt: "2026-11-27T10:00:00.000Z", engineVersion: 14, base: null };
});
const nelFile = async () => (await getProject(P))[MANUAL_EDITS_PATH];
const mossa = { net: "SIG", from: { x: -5, y: 0 }, to: { x: -5, y: -0.02 } };

describe("move_imported_vias", () => {
  it("e' tra gli strumenti, con la sua descrizione onesta e una richiesta che non ammette altro", async () => {
    const lista = await chiama("tools/list", {});
    const tool = (lista.risultato as { tools: Array<{ name: string; description: string; inputSchema: { properties: { move: { maxItems: number; items: { additionalProperties?: boolean } } } } }> }).tools.find((t) => t.name === "move_imported_vias")!;
    expect(tool).toBeDefined();
    expect(tool.description).toMatch(/mai toglierle o aggiungerne, mai cambiarne misura o strati/);
    expect(tool.description).toMatch(/al massimo 20 vie, al massimo 0\.5 mm ciascuna/);
    expect(tool.description).toMatch(/Tutto o niente/);
    expect(tool.inputSchema.properties.move.maxItems).toBe(20);
    expect(tool.inputSchema.properties.move.items.additionalProperties).toBe(false);
  });

  it("sposta la via col token del proprietario, con le piste che la seguono, e risponde con le voci cambiate", async () => {
    const r = await strumento({ projectId: P, move: [mossa] });
    expect(r.isError).toBe(false);
    const corpo = JSON.parse(r.testo) as { ok: boolean; moved: unknown[]; rewritten: unknown[]; note: string };
    expect(corpo.ok).toBe(true);
    expect(corpo.moved).toEqual([{ net: "SIG", from: { x: -5, y: 0 }, to: { x: -5, y: -0.02 }, entries: 3 }]);
    expect(corpo.rewritten).toHaveLength(3);
    expect(corpo.note).toMatch(/compila/);
    const routes = parseManualEdits(await nelFile()).pcb_routes;
    expect(routes.map((x) => x.points)).toEqual([
      [top(-9.49, 0), top(-5.02, 0), top(-5, -0.02)],
      [top(-5, -0.02), bottom(-5, -0.02)],
      [bottom(-5, -0.02), bottom(-4.98, 0), bottom(5, 0)],
      NEL_FILE[3].points,
      NEL_FILE[4].points,
    ]);
  }, 120_000);

  it("solo per chi possiede il progetto; senza scheda compilata o con una richiesta che cambia altro non scrive niente", async () => {
    stato.proprietario = false;
    const negato = await strumento({ projectId: P, move: [mossa] });
    expect(negato.isError).toBe(true);
    expect(negato.testo).toMatch(/solo chi possiede il progetto/);
    stato.proprietario = true;
    // a size is not a thing this tool changes: refused by the schema, not read around
    const misura = await strumento({ projectId: P, move: [{ ...mossa, outerDiameter: 0.9 }] });
    expect(misura.isError).toBe(true);
    // more than the most one move may be
    const lontana = await strumento({ projectId: P, move: [{ ...mossa, to: { x: -5, y: -0.6 } }] });
    expect(lontana.isError).toBe(true);
    expect(lontana.testo).toMatch(/troppi/);
    stato.riga = null;
    const senzaScheda = await strumento({ projectId: P, move: [mossa] });
    expect(senzaScheda.isError).toBe(true);
    expect(senzaScheda.testo).toMatch(/compila prima/);
    expect(await nelFile()).toBe(FILE);
  });
});
