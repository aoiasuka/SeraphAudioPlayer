import { describe, expect, it } from "vitest";
import { streamingSourceInput, trackMergeKey } from "./trackIdentity";
import type { Track } from "@/types/track";

describe("BV 大小写兼容", () => {
  it("本地 BV 文件名不作为流媒体来源，也不会误合并不同后缀", () => {
    const track = { id: "local-one", path: "D:/Music/BV1AbCdEfG12-123.m4a" } as Track;
    const other = { ...track, id: "local-two", path: "D:/Music/BV1AbCdEfG12-456.m4a" };
    expect(streamingSourceInput(track)).toBe("");
    expect(trackMergeKey(track)).not.toBe(trackMergeKey(other));
  });

  it("从旧小写 ID 对应的缓存文件名恢复原 BV 号", () => {
    const track = { id: "bilibili-bv1AbCdEfG12".toLowerCase(), path: "D:/cache/BV1AbCdEfG12-123.m4a" } as Track;
    expect(streamingSourceInput(track)).toBe("https://www.bilibili.com/video/BV1AbCdEfG12");
    expect(trackMergeKey(track)).toBe(trackMergeKey({ ...track, sourceId: "BV1AbCdEfG12" }));
  });
});
