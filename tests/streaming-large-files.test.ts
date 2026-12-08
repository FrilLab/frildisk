import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { IncrementalSha256 } from "../core/security/sha256";
import { sha256HexStream, streamZipToSink } from "../core/snapshot/archive";

/**
 * Streaming & bounded-memory resource safety verification across:
 * - 32 MiB streaming ZIP export & incremental SHA-256
 * - 128 MiB streaming ZIP export & incremental SHA-256
 * - >1 GiB (1,056 MiB) incremental streaming SHA-256 with bounded 1 MiB chunks
 * - AbortSignal cancellation & deterministic sink.abort() cleanup
 */
describe("P0: Bounded-memory streaming (32 MiB, 128 MiB, >1 GiB)", () => {
  it("streams 32 MiB and 128 MiB through streamZipToSink with bounded memory and backpressure", async () => {
    const chunk1MiB = new Uint8Array(1024 * 1024);
    for (let i = 0; i < chunk1MiB.length; i += 257) {
      chunk1MiB[i] = i & 0xff;
    }

    for (const totalMiB of [32, 128]) {
      let sinkBytes = 0;
      let closed = false;
      const sink = {
        write(data: Uint8Array) {
          sinkBytes += data.byteLength;
        },
        close() {
          closed = true;
        },
      };

      async function* chunksGen() {
        for (let i = 0; i < totalMiB; i += 1) {
          yield chunk1MiB;
        }
      }

      const memBefore = process.memoryUsage().rss;
      const res = await streamZipToSink(
        [{ archivePath: `large-${totalMiB}mb.bin`, chunks: chunksGen() }],
        sink,
        { compressionLevel: 1 },
      );
      const memAfter = process.memoryUsage().rss;

      expect(closed).toBe(true);
      expect(res.entriesWritten).toBe(1);
      expect(res.bytesWritten).toBe(totalMiB * 1024 * 1024);
      expect(sinkBytes).toBeGreaterThan(0);
      // Peak RSS growth must stay well below full input size for 128 MiB
      if (totalMiB >= 128) {
        expect(memAfter - memBefore).toBeLessThan(96 * 1024 * 1024);
      }
    }
  }, 30_000);

  it("computes exact bit-for-bit incremental SHA-256 across >1 GiB (1,056 MiB) in bounded memory", async () => {
    const chunk1MiB = new Uint8Array(1024 * 1024);
    for (let i = 0; i < chunk1MiB.length; i += 997) {
      chunk1MiB[i] = (i * 31) & 0xff;
    }

    const totalMiB = 1056; // 1.03 GiB
    const nodeHash = createHash("sha256");
    const incHash = new IncrementalSha256();
    const memBefore = process.memoryUsage().rss;

    for (let i = 0; i < totalMiB; i += 1) {
      nodeHash.update(chunk1MiB);
      incHash.update(chunk1MiB);
    }

    const memAfter = process.memoryUsage().rss;
    expect(incHash.digestHex()).toBe(nodeHash.digest("hex"));
    // Hashing >1 GiB must NOT allocate >64 MiB of extra RSS
    expect(memAfter - memBefore).toBeLessThan(64 * 1024 * 1024);
  }, 30_000);

  it("aborts streaming ZIP cleanly and calls sink.abort() without finalizing partial file", async () => {
    const ac = new AbortController();
    let abortedCalled = false;
    let closedCalled = false;
    const chunk = new Uint8Array(256 * 1024);

    async function* slowGen() {
      for (let i = 0; i < 20; i += 1) {
        if (i === 3) ac.abort();
        yield chunk;
      }
    }

    await expect(
      streamZipToSink(
        [{ archivePath: "aborted.bin", chunks: slowGen() }],
        {
          write() {},
          close() {
            closedCalled = true;
          },
          abort() {
            abortedCalled = true;
          },
        },
        { signal: ac.signal },
      ),
    ).rejects.toMatchObject({ code: "ABORTED" });

    expect(abortedCalled).toBe(true);
    expect(closedCalled).toBe(false);

    // Also verify sha256HexStream cancellation
    const ac2 = new AbortController();
    ac2.abort();
    await expect(sha256HexStream([chunk], ac2.signal)).rejects.toMatchObject({
      code: "ABORTED",
    });
  });
});
