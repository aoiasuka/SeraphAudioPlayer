import { describe, expect, it } from "vitest";
import { streamingSourceInput, trackMergeKey } from "./trackIdentity";
import type { Track } from "@/types/track";

describe("BV 大小写兼容", () => {
  it("从旧小写 ID 对应的缓存文件名恢复原 BV 号", () => {
    const track = { id: "bilibili-bv1AbCdEfG12".toLowerCase(), path: "D:/cache/BV1AbCdEfG12-123.m4a" } as Track;
    expect(streamingSourceInput(track)).toBe("https://www.bilibili.com/video/BV1AbCdEfG12");
    expect(trackMergeKey(track)).toBe(trackMergeKey({ ...track, sourceId: "BV1AbCdEfG12" }));
  });
});
