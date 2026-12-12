import { describe, expect, it } from "vitest";
import cases from "../../fixtures/eq-response.json";
import { combinedResponseDb } from "./eqResponse";
import type { EqBand } from "@/types/dsp";

describe("EQ 前后端共享频响基准", () => {
  it("五种滤波器在四种采样率下与共享基准一致", () => {
    for (const entry of cases) {
      const actual = combinedResponseDb(entry.preamp, entry.bands as EqBand[], entry.freqs, entry.sampleRate);
      actual.forEach((db, index) => expect(db).toBeCloseTo(entry.expected[index]!, 4));
    }
  });
});
