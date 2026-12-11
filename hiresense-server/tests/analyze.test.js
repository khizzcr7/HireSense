const request = require("supertest");

const mockGenerateContent = jest.fn();

jest.mock("@google/genai", () => ({
  GoogleGenAI: jest.fn(() => ({
    models: { generateContent: mockGenerateContent },
  })),
}));

// Pin the limit so a developer's local .env cannot change what the tests expect.
process.env.MAX_UPLOAD_MB = "5";

const { app } = require("../index");

const MB = 1024 * 1024;

// Builds a minimal one-page PDF in memory, so no PDF file is committed.
const buildPdf = (text) => {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });

  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((offset) => {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, "latin1");
};

const analyzeWith = (fields, file = buildPdf("Sam Shade - Junior Java Developer"), filename = "SamResume.pdf") => {
  const req = request(app).post("/api/analyze");
  Object.entries(fields).forEach(([key, value]) => req.field(key, value));
  return req.attach("resume", file, { filename, contentType: "application/pdf" });
};

const analyze = (file, { field = "resume", filename = "resume.pdf" } = {}) =>
  request(app)
    .post("/api/analyze")
    .field("jobTitle", "React Developer")
    .attach(field, file, { filename, contentType: "application/pdf" });

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

beforeEach(() => {
  app.clearAnalyzeCache();
  mockGenerateContent.mockClear();
  mockGenerateContent.mockResolvedValue({ text: "## Mock feedback" });
});

describe("POST /api/analyze upload validation", () => {
  test("analyzes a valid PDF under the size limit", async () => {
    const res = await analyze(buildPdf("Jane Doe - React developer"));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ feedback: "## Mock feedback" });
    expect(mockGenerateContent).toHaveBeenCalledTimes(1);
    const prompt = mockGenerateContent.mock.calls[0][0].contents[0].parts[0].text;
    expect(prompt).toContain("Jane Doe - React developer");
  });

  test("parses PDFs small enough to come from Node's shared buffer pool", async () => {
    const names = ["Jane Doe", "John Smith", "Priya Patel"];

    for (const name of names) {
      const pdf = buildPdf(`${name} - React developer`);
      expect(pdf.length).toBeLessThan(Buffer.poolSize / 2);

      const res = await analyze(pdf);

      expect(res.status).toBe(200);
      const prompt = mockGenerateContent.mock.lastCall[0].contents[0].parts[0].text;
      expect(prompt).toContain(`${name} - React developer`);
    }
  });

  test("returns cached feedback for an identical repeat upload without calling the model again", async () => {
    const pdf = buildPdf("Jane Doe - React developer");

    const first = await analyze(pdf);
    expect(first.status).toBe(200);
    expect(mockGenerateContent).toHaveBeenCalledTimes(1);

    const second = await analyze(pdf);
    expect(second.status).toBe(200);
    expect(second.body.feedback).toBe("## Mock feedback");
    expect(mockGenerateContent).toHaveBeenCalledTimes(1);
  });

  test("rejects a non-PDF file renamed to .pdf with 400", async () => {
    const res = await analyze(Buffer.from("just some plain text"));

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not a readable PDF/i);
    expect(mockGenerateContent).not.toHaveBeenCalled();
  });

  test("rejects an empty file with 400", async () => {
    const res = await analyze(Buffer.alloc(0));

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not a readable PDF/i);
    expect(mockGenerateContent).not.toHaveBeenCalled();
  });

  test("rejects a file with a PDF header but a corrupt body with 400", async () => {
    const res = await analyze(Buffer.from("%PDF-1.4\nthis is not a real document"));

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not a readable PDF/i);
    expect(res.body.error).not.toMatch(/Invalid PDF structure/);
    expect(mockGenerateContent).not.toHaveBeenCalled();
  });

  test("rejects a 6 MB PDF with 400 and names the limit", async () => {
    const oversized = Buffer.concat([
      buildPdf("Jane Doe - React developer"),
      Buffer.alloc(6 * MB),
    ]);

    const res = await analyze(oversized);

    expect(res.status).toBe(400);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body.error).toMatch(/too large/i);
    expect(res.body.error).toContain("5 MB");
    expect(mockGenerateContent).not.toHaveBeenCalled();
  });

  test("rejects a file sent under the wrong field name with 400", async () => {
    const res = await analyze(buildPdf("Jane Doe"), { field: "cv" });

    expect(res.status).toBe(400);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body.error).toMatch(/"resume" field/);
    expect(mockGenerateContent).not.toHaveBeenCalled();
  });

  test("still returns 400 when no file is uploaded", async () => {
    const res = await request(app)
      .post("/api/analyze")
      .field("jobTitle", "React Developer");

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Resume file missing or not uploaded.");
    expect(mockGenerateContent).not.toHaveBeenCalled();
  });
});

describe("POST /api/analyze job field validation", () => {
  const expectRejected = (res, field) => {
    expect(res.status).toBe(400);
    expect(res.body.error).toContain(field);
    expect(mockGenerateContent).not.toHaveBeenCalled();
  };
  
  test("rejects a missing job title", async () => {
    expectRejected(await analyzeWith({}), "jobTitle");
  });

  test("rejects an empty job title", async () => {
    expectRejected(await analyzeWith({ jobTitle: "" }), "jobTitle");
  });

  test("rejects job title with whitespace", async () => {
    expectRejected(await analyzeWith({ jobTitle: "   "}), "jobTitle");
  });

  test("rejects job title with over 200 characters", async () => {
    expectRejected(await analyzeWith({ jobTitle: "testTitle".repeat(23) }), "jobTitle");
  });

  test("accepts a job title with exactly 200 characters", async () => {
    const res = await analyzeWith({ jobTitle: "Test".repeat(50)});
    expect(res.status).toBe(200);
  });

  test("accepts a job title after trimming length", async () => {
    const res = await analyzeWith({ jobTitle: `   ${"abcd".repeat(50)}   `});
    expect(res.status).toBe(200);
  })

  test("rejects job description with over 20,000 characters", async () => {
    expectRejected(await analyzeWith({ jobTitle: "Dev", jobDesc: "a".repeat(20001) }), "jobDesc");
  });

  test("rejects a multi-megabyte jobDesc, naming the field", async () => {
    expectRejected(await analyzeWith({ jobTitle: "Dev", jobDesc: "overMB".repeat(2 * MB) }), "Invalid");
  });  

  test("accepts a job description with exactly 20,000 characters", async () => {
    const res = await analyzeWith({ jobTitle: "Software Engineer", jobDesc: "a".repeat(20000) });
    expect(res.status).toBe(200);
  });

  test("accepts a job description omitted", async () => {
    const res = await analyzeWith({ jobTitle: "Cloud Engineer"});
    expect(res.status).toBe(200);
    const prompt = mockGenerateContent.mock.calls[0][0].contents[0].parts[0].text;
    expect(prompt).toContain("Job Description: N/A");
  });

  test("validate job fields before checking the PDF", async () => {
    const res = await analyzeWith(
      { jobTitle: "" },
      Buffer.from("not a pdf"),
      "resume.txt"
    );

    console.info(typeof res, res?.constructor?.name, Object.keys(res ?? {}));
    expectRejected(res, "jobTitle");
  });
});
