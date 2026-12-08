import { useEffect, useState } from "react";
import { formatBytes } from "../../../core/i18n";
import type {
  AiArtifactCandidate,
  ByteUnitSystem,
  DuplicateGroup,
  LocaleCode,
} from "../../../core/storage/types";
import {
  type OpenTabTarget,
  sendRequest,
} from "../../../core/transport/protocol";
import { Badge, Button } from "../../components/primitives";

export function AiDuplicatesPanel({
  target,
  locale,
  unitSystem,
  onError,
}: {
  target: OpenTabTarget;
  locale: LocaleCode;
  unitSystem: ByteUnitSystem;
  onError: (msg: string | null) => void;
}) {
  const [artifacts, setArtifacts] = useState<AiArtifactCandidate[]>([]);
  const [duplicates, setDuplicates] = useState<DuplicateGroup[]>([]);
  const [dupReqId, setDupReqId] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      onError(null);
      const res = await sendRequest({
        type: "INSPECT_AI_ARTIFACTS",
        tabId: target.tabId,
        origin: target.origin,
      });
      if (!res.ok) onError(res.error.message);
      else setArtifacts(res.data);
    })();
  }, [target.tabId, target.origin, onError]);

  async function handleFindDuplicates() {
    const reqId = `dup-${Date.now()}`;
    setDupReqId(reqId);
    onError(null);
    const res = await sendRequest({
      type: "FIND_DUPLICATES",
      tabId: target.tabId,
      origin: target.origin,
      requestId: reqId,
    });
    setDupReqId(null);
    if (!res.ok) onError(res.error.message);
    else setDuplicates(res.data);
  }

  return (
    <div className="space-y-4">
      <div className="fd-surface rounded-lg p-3 space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold">
            Local AI &amp; Large Binary Artifacts (Never Executed)
          </h3>
          <Badge variant="blue">{artifacts.length} detected</Badge>
        </div>
        {artifacts.length === 0 ? (
          <div className="text-xs fd-text-muted">
            No ONNX, GGUF, SafeTensors, WASM, or large binary artifacts detected
            in OPFS or Cache Storage.
          </div>
        ) : (
          <div className="overflow-x-auto rounded border">
            <table className="w-full text-left text-xs">
              <thead className="fd-surface-muted border-b text-[11px]">
                <tr>
                  <th className="px-2.5 py-1.5">Artifact</th>
                  <th className="px-2.5 py-1.5">Format</th>
                  <th className="px-2.5 py-1.5">Verification</th>
                  <th className="px-2.5 py-1.5">Storage</th>
                  <th className="px-2.5 py-1.5">Size</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {artifacts.map((a) => (
                  <tr key={a.id}>
                    <td className="px-2.5 py-1.5 font-mono">{a.path}</td>
                    <td className="px-2.5 py-1.5 uppercase font-semibold">
                      {a.detectedFormat}
                      {a.headerInfo && (
                        <span className="ml-1 font-normal normal-case fd-text-muted">
                          ({a.headerInfo})
                        </span>
                      )}
                    </td>
                    <td className="px-2.5 py-1.5">
                      <Badge
                        variant={
                          a.verification === "header-verified"
                            ? "green"
                            : "yellow"
                        }
                      >
                        {a.verification}
                      </Badge>
                    </td>
                    <td className="px-2.5 py-1.5">{a.storageKind}</td>
                    <td className="px-2.5 py-1.5 font-mono">
                      {formatBytes(a.bytes, unitSystem, locale)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="fd-surface rounded-lg p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold">
              On-Demand Duplicate Detection (Streaming SHA-256)
            </h3>
            <p className="text-[11px] fd-text-muted">
              Size pre-filtered with incremental streaming SHA-256. Duplicates
              are never deleted automatically.
            </p>
          </div>
          {dupReqId ? (
            <Button
              size="xs"
              variant="danger"
              onClick={() =>
                void sendRequest({
                  type: "ABORT_OPERATION",
                  requestId: dupReqId,
                })
              }
            >
              Cancel Scan
            </Button>
          ) : (
            <Button
              size="xs"
              variant="primary"
              onClick={() => void handleFindDuplicates()}
            >
              Scan for Duplicates
            </Button>
          )}
        </div>

        {duplicates.length === 0 ? (
          <div className="text-xs fd-text-muted">
            No duplicate groups reported yet. Click &ldquo;Scan for
            Duplicates&rdquo; to hash same-sized OPFS files.
          </div>
        ) : (
          <div className="space-y-2">
            {duplicates.map((g) => (
              <div
                key={g.sha256}
                className="rounded border p-2.5 text-xs space-y-1"
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono text-[11px]">
                    SHA-256: {g.sha256.slice(0, 20)}…
                  </span>
                  <Badge variant="yellow">
                    {g.entries.length} identical copies •{" "}
                    {formatBytes(g.totalWastedBytes, unitSystem, locale)} extra
                  </Badge>
                </div>
                <ul className="list-disc pl-5 font-mono text-[11px]">
                  {g.entries.map((e) => (
                    <li key={e.path}>
                      {e.path} ({formatBytes(g.bytes, unitSystem, locale)})
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
