import { type IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import type { Express } from "express";
import { describe, expect, it, vi } from "vitest";

import { createApiApp } from "../../src/api/apiServer.js";

const officeId = "12121212-1212-4212-8212-121212121212";
const districtId = "11111111-1111-4111-8111-111111111111";
const officialsPath = `/api/offices/${officeId}/districts/${districtId}/officials`;

const officeOfficials = {
  office_id: officeId,
  office_name: "U.S. Senator",
  office_summary: "Votes on federal laws.",
  district_id: districtId,
  district_name: "North Carolina",
  holders: [
    {
      seat_label: "Class 2",
      candidate_id: "44444444-4444-4444-8444-444444444444",
      name: "Alex Rivera",
      party: "Republican",
      vacancy: false,
    },
    { seat_label: "Class 3", candidate_id: null, name: null, party: null, vacancy: true },
  ],
};

// Same in-process request helper as apiServer.test.ts, without a request body.
async function invokeExpressApp(
  app: Express,
  input: { method: string; path: string; headers?: Record<string, string> }
): Promise<{ statusCode: number; headers: Record<string, string>; body: unknown }> {
  const request = Readable.from([]) as IncomingMessage;
  Object.assign(request, {
    method: input.method,
    url: input.path,
    headers: input.headers ?? {},
    socket: {
      remoteAddress: "127.0.0.1",
    },
  });

  const response = new ServerResponse(request);
  const responseChunks: Buffer[] = [];
  const socket = new Writable({
    write(chunk, _encoding, callback) {
      responseChunks.push(Buffer.from(chunk));
      callback();
    },
  });
  response.assignSocket(socket as never);

  return await new Promise((resolve, reject) => {
    response.on("finish", () => {
      const rawResponse = Buffer.concat(responseChunks).toString("utf8");
      const [, rawBody = ""] = rawResponse.split("\r\n\r\n");
      const body =
        rawBody.length > 0 && String(response.getHeader("content-type") ?? "").includes("application/json")
          ? JSON.parse(rawBody)
          : rawBody;
      const headers = Object.fromEntries(
        Object.entries(response.getHeaders()).map(([key, value]) => [key, String(value)])
      );
      resolve({ statusCode: response.statusCode, headers, body });
    });
    response.on("error", reject);
    app(request, response);
  });
}

describe("GET /api/offices/:office_id/districts/:district_id/officials", () => {
  it("serves the office with its current officials", async () => {
    const lookupOfficeOfficials = vi.fn().mockResolvedValue(officeOfficials);
    const app = createApiApp({ resolveAddress: vi.fn(), lookupOfficeOfficials });

    const response = await invokeExpressApp(app, { method: "GET", path: officialsPath });

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual(officeOfficials);
    expect(lookupOfficeOfficials).toHaveBeenCalledWith(officeId, districtId);
  });

  it("serves the office with no holders to a demo request", async () => {
    const lookupOfficeOfficials = vi.fn().mockResolvedValue(officeOfficials);
    const app = createApiApp({ resolveAddress: vi.fn(), lookupOfficeOfficials });

    const response = await invokeExpressApp(app, {
      method: "GET",
      path: officialsPath,
      headers: { "x-voteapp-demo": "1" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ ...officeOfficials, holders: [] });
  });

  it.each([
    ["an invalid office id", `/api/offices/not-a-uuid/districts/${districtId}/officials`],
    ["an invalid district id", `/api/offices/${officeId}/districts/not-a-uuid/officials`],
    ["a path of the wrong shape", `/api/offices/${officeId}`],
  ])("answers 400 for %s", async (_label, path) => {
    const lookupOfficeOfficials = vi.fn();
    const app = createApiApp({ resolveAddress: vi.fn(), lookupOfficeOfficials });

    const response = await invokeExpressApp(app, { method: "GET", path });

    expect(response.statusCode).toBe(400);
    expect(lookupOfficeOfficials).not.toHaveBeenCalled();
  });

  it("answers 404 when the office or district does not exist", async () => {
    const lookupOfficeOfficials = vi.fn().mockResolvedValue(null);
    const app = createApiApp({ resolveAddress: vi.fn(), lookupOfficeOfficials });

    const response = await invokeExpressApp(app, { method: "GET", path: officialsPath });

    expect(response.statusCode).toBe(404);
    expect(response.body).toEqual({
      error: {
        code: "not_found",
        message: "Office not found",
      },
    });
  });

  it("answers 405 for non-GET methods", async () => {
    const lookupOfficeOfficials = vi.fn();
    const app = createApiApp({ resolveAddress: vi.fn(), lookupOfficeOfficials });

    const response = await invokeExpressApp(app, { method: "POST", path: officialsPath });

    expect(response.statusCode).toBe(405);
    expect(response.headers).toMatchObject({ allow: "GET" });
    expect(response.body).toEqual({
      error: {
        code: "method_not_allowed",
        message: "Use GET /api/offices/:office_id/districts/:district_id/officials",
      },
    });
    expect(lookupOfficeOfficials).not.toHaveBeenCalled();
  });
});
