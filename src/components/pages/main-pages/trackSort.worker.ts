import { trackCollator } from "./trackFilters";

// 只接收当前排序列。稳定排序的下标直接转移给主线程，曲目和歌词不跨线程复制。
self.onmessage = ({ data: values }: MessageEvent<string[]>) => {
  const order = Uint32Array.from(values, (_, i) => i);
  order.sort((a, b) => trackCollator.compare(values[a]!, values[b]!));
  self.postMessage(order, { transfer: [order.buffer] });
};
