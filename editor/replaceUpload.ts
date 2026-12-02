/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { CloudUpload } from "@vencord/discord-types";
import { ChannelStore, DraftType, showToast, UploadAttachmentStore, UploadHandler } from "@webpack/common";

import { EDIT_DOC_SYMBOL } from "../constants";
import { logger } from "../logger";
import { sanitizeFileName, stripExtension } from "./encode";
import { Doc } from "./model";

export const MAX_ATTACHMENTS = 10;
const ACCEPT_TIMEOUT_MS = 4000;
const LATE_WATCH_MS = 60_000;

const claimed = new Set<string>();
let lateWatchers = 0;

function getUploads(channelId: string, draftType: number): CloudUpload[] {
  return UploadAttachmentStore.getUploads(channelId, draftType as any) ?? [];
}

function findDraftType(original: CloudUpload): number {
  const types = Object.values(DraftType).filter((v): v is number => typeof v === "number");
  for (const type of types) {
    try {
      if (getUploads(original.channelId, type).some(u => u.uniqueId === original.uniqueId))
        return type;
    } catch { /* ignore */ }
  }
  return DraftType.ChannelMessage;
}

export function isDraftFull(original: CloudUpload): boolean {
  return getUploads(original.channelId, findDraftType(original)).length >= MAX_ATTACHMENTS;
}

function removeLateCopy(channelId: string, draftType: number, isLateCopy: (u: CloudUpload) => boolean) {
  lateWatchers++;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    lateWatchers--;
    clearTimeout(timer);
    UploadAttachmentStore.removeChangeListener(check);
  };
  function check() {
    const late = getUploads(channelId, draftType).find(isLateCopy);
    if (!late) return;
    finish();
    setTimeout(() => {
      try { (late as any).cancel?.(); } catch { }
      try {
        late.removeFromMsgDraft();
        showToast({ text: "ImageTools: the edited image showed up late, so it was removed again. Your original is still attached." });
      } catch (e) {
        logger.error("replaceUpload: couldn't remove the late copy", e);
      }
    }, 0);
  }
  const timer = setTimeout(finish, LATE_WATCH_MS);
  UploadAttachmentStore.addChangeListener(check);
  check();
}

export async function replaceUpload(original: CloudUpload, blob: Blob, ext: string, mime: string, doc: Doc, name = stripExtension(original.filename)): Promise<File | null> {
  const channel = ChannelStore.getChannel(original.channelId);
  if (!channel) throw new Error("ImageTools: channel not found for upload");

  const draftType = findDraftType(original);
  const file = new File([blob], sanitizeFileName(name, ext), { type: mime });

  const beforeIds = new Set(getUploads(original.channelId, draftType).map(u => u.uniqueId));

  const fallbackOk = lateWatchers === 0;
  const isOurs = (u: CloudUpload) => !claimed.has(u.uniqueId)
    && (u.item?.file === file || (fallbackOk && !beforeIds.has(u.uniqueId)));

  const { spoiler } = original;
  const { description } = original;

  UploadHandler.promptToUpload([file], channel, draftType);

  const started = Date.now();
  let attempt = 0;
  while (true) {
    const fresh = getUploads(original.channelId, draftType).find(isOurs);
    if (fresh) {
      claimed.add(fresh.uniqueId);
      fresh.spoiler = spoiler;
      if (description) fresh.description = description;
      (fresh as any)[EDIT_DOC_SYMBOL] = doc;
      try { (original as any).cancel?.(); } catch { }
      try { original.removeFromMsgDraft(); } catch (e) { logger.error("replaceUpload: removeFromMsgDraft failed", e); }
      return file;
    }
    if (Date.now() - started >= ACCEPT_TIMEOUT_MS) break;
    await new Promise(r => setTimeout(r, attempt++ < 3 ? 16 : 100));
  }

  removeLateCopy(original.channelId, draftType, u => !claimed.has(u.uniqueId) && u.item?.file === file);
  return null;
}
