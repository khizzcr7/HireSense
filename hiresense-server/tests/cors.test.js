const request = require("supertest");

jest.mock("@google/genai", () => ({
  GoogleGenAI: jest.fn(() => ({
    models: { generateContent: jest.fn() },
  })),
}));

const loadApp = (origins) => {
  jest.resetModules();
  if (origins === undefined) {
    delete process.env.ALLOWED_ORIGINS;
  } else {
    process.env.ALLOWED_ORIGINS = origins;
  }
  return require("../index").app;
};

const acao = (res) => res.headers["access-control-allow-origin"];

describe("CORS allowlist", () => {
  afterAll(() => delete process.env.ALLOWED_ORIGINS);
  
  test("allow the default origin", async () => {
    const res = await request(loadApp()).get("/api/health")
      .set("Origin", "http://localhost:5173");

    expect(acao(res)).toBe("http://localhost:5173");
  });

  test("sends no CORS header for other origins", async () => {
    const res = await request(loadApp()).get("/api/health")
      .set("Origin", "http://evillink.example");

    expect(acao(res)).toBeUndefined();
  });

  test("ALLOWED_ORIGINS changes behaviour without a code change", async () => {
    const app = loadApp("https://a.com, https://b.com");
    const ok = await request(app).get("/api/health").set("Origin", "https://b.com");
    console.info(ok.status, ok.headers, process.env.ALLOWED_ORIGINS);
    expect(acao(ok)).toBe("https://b.com");
    const blocked = await request(app).get("/api/health").set("Origin", "http://localhost:5173");
    expect(acao(blocked)).toBeUndefined();
  });
});