import { validateRuntimeSender } from "../core/security/guard";
import { validateRuntimeRequest } from "../core/security/request-validator";
import type { FrilDiskResponse } from "../core/transport/protocol";
import { handleCleanupMessage } from "./handlers/cleanup";
import { handleInspectionMessage } from "./handlers/inspection";
import { handleRestoreMessage } from "./handlers/restore";
import { handleRulesMessage } from "./handlers/rules";
import { handleScanMessage } from "./handlers/scan";
import { handleSettingsMessage } from "./handlers/settings";
import { handleSnapshotsMessage } from "./handlers/snapshots";
import { type BackgroundContext, fail, toStorageError } from "./types";

const HANDLERS = [
  handleScanMessage,
  handleSettingsMessage,
  handleCleanupMessage,
  handleInspectionMessage,
  handleSnapshotsMessage,
  handleRestoreMessage,
  handleRulesMessage,
] as const;

export async function routeRuntimeMessage(
  ctx: BackgroundContext,
  rawMessage: unknown,
  sender: chrome.runtime.MessageSender,
): Promise<FrilDiskResponse> {
  const senderCheck = validateRuntimeSender(sender, chrome.runtime.id);
  if (!senderCheck.ok) {
    return fail(senderCheck.error);
  }

  const reqCheck = validateRuntimeRequest(rawMessage);
  if (!reqCheck.ok) {
    return fail(reqCheck.error);
  }

  try {
    for (const handler of HANDLERS) {
      const response = await handler(ctx, reqCheck.request);
      if (response !== null) {
        return response;
      }
    }
    return fail({
      code: "UNSUPPORTED_CAPABILITY",
      message: `No handler registered for ${reqCheck.request.type}.`,
      recoverable: false,
    });
  } catch (err) {
    return fail(toStorageError(err));
  }
}
