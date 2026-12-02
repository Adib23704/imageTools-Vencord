/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { closeModal, openModal } from "@utils/modal";
import { CloudUpload } from "@vencord/discord-types";
import { Modal, showToast, useEffect, useMemo, useRef, useState } from "@webpack/common";
import { ComponentType } from "react";

import { DEFAULTS, EDIT_DOC_SYMBOL } from "../constants";
import { logger } from "../logger";
import { settings } from "../settings";
import { CanvasStage, StageApi, ZOOM_KEY_STEP } from "./CanvasStage";
import { insertRectInView, normRect, Rect } from "./geometry";
import { History } from "./history";
import { fileToCanvas } from "./loadImage";
import { cloneObjects, Doc, newId, Obj, Style, ToolId } from "./model";
import { OptionsStrip } from "./OptionsStrip";
import { promptText } from "./prompt";
import { legacyIntensity } from "./region";
import { clearRegionCache } from "./render";
import { SizeBar } from "./SizeBar";
import { Toolbar } from "./Toolbar";
import { bakeCrop } from "./transforms";

const M = Modal as ComponentType<any>;

const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "url", "password", "tel", "number"]);

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(target.type);
}

const MODAL_SELECTOR = '[data-mana-component="modal"]';

function isEditorTarget(target: EventTarget | null, root: HTMLElement | null): boolean {
  if (!root || !(target instanceof Node)) return false;
  const scope = root.closest<HTMLElement>(MODAL_SELECTOR) ?? root;
  if (scope.contains(target)) return true;
  if (target === document.body || target === document.documentElement) {
    const modals = document.querySelectorAll(MODAL_SELECTOR);
    return modals.length === 0 || modals[modals.length - 1] === scope;
  }
  return false;
}

export interface SaveState { saving: boolean; }

let lastTool: ToolId | null = null;
let lastStyle: Style | null = null;

function cloneCanvas(src: HTMLCanvasElement): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = src.width;
  c.height = src.height;
  c.getContext("2d")!.drawImage(src, 0, 0);
  return c;
}

function upgradeRegions(objs: Obj[], base: HTMLCanvasElement) {
  for (const o of objs) {
    if (o.type !== "blur" && o.type !== "pixelate") continue;
    if (o.ref && o.ref.w > 0 && o.ref.h > 0) continue;
    o.intensity = legacyIntensity(o.type, o.intensity, base.width, base.height);
    o.ref = { w: base.width, h: base.height };
  }
}

async function decodeInsert(file: File, baseW: number, baseH: number): Promise<ImageBitmap> {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, (baseW * 2) / bmp.width, (baseH * 2) / bmp.height);
  if (k >= 1) return bmp;
  try {
    return await createImageBitmap(bmp, {
      resizeWidth: Math.max(1, Math.round(bmp.width * k)),
      resizeHeight: Math.max(1, Math.round(bmp.height * k)),
      resizeQuality: "high"
    });
  } finally {
    bmp.close();
  }
}

function insetCropRect(base: HTMLCanvasElement): Rect {
  const ix = base.width * 0.08, iy = base.height * 0.08;
  return { x: ix, y: iy, w: base.width - ix * 2, h: base.height - iy * 2 };
}

export async function openEditor(upload: CloudUpload) {
  try {
    if (!(upload as any)[EDIT_DOC_SYMBOL] && upload.item.file.type === "image/gif") {
      showToast({ text: "Editing a GIF turns it into a still image." });
    }
    const stashed: Doc | undefined = (upload as any)[EDIT_DOC_SYMBOL];
    const base = stashed ? stashed.base : await fileToCanvas(upload.item.file);
    logger.debug("editor opening:", base.width, "x", base.height, stashed ? "(re-edit)" : "(new)");
    const initial: Doc = stashed
      ? { base: stashed.base, objects: cloneObjects(stashed.objects), selectedId: null }
      : { base, objects: [], selectedId: null };
    upgradeRegions(initial.objects, initial.base);
    const save: SaveState = { saving: false };
    const key = openModal(modalProps => <EditorModal modalProps={modalProps} upload={upload} initialDoc={initial} save={save} />, {
      onCloseRequest: () => { if (!save.saving) closeModal(key); }
    });
  } catch (e) {
    logger.error("openEditor failed:", e);
    showToast({ text: "ImageTools couldn't open the editor. The console has details.", variant: "critical" });
  }
}

function EditorModal({ modalProps, upload, initialDoc, save }: { modalProps: any; upload: CloudUpload; initialDoc: Doc; save: SaveState; }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<Doc>(initialDoc);
  const [tool, setTool] = useState<ToolId>(() => (settings.store.rememberLastTool ? (lastTool ?? "select") : "select"));
  const [style, setStyle] = useState<Style>(lastStyle ?? {
    color: settings.store.defaultBrushColor, width: settings.store.defaultBrushWidth,
    fill: false, fontSize: DEFAULTS.fontSize, blurIntensity: DEFAULTS.blurIntensity, pixelIntensity: DEFAULTS.pixelIntensity,
  });
  const [history] = useState(() => new History());
  const [cropRect, setCropRect] = useState<Rect | null>(() => (tool === "crop" ? insetCropRect(initialDoc.base) : null));
  const [originalBase] = useState(() => cloneCanvas(initialDoc.base));
  const stageApi = useRef<StageApi | null>(null);
  const [zoom, setZoom] = useState(1);
  const rerender = () => setDoc(d => ({ ...d }));
  const docRef = useRef(doc);
  docRef.current = doc;
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  useEffect(() => { lastStyle = style; }, [style]);
  useEffect(() => () => clearRegionCache(), []);

  function pushHistory() { history.push(doc); }
  function mutate(fn: (d: Doc) => void) { history.push(doc); setDoc(d => { const nd = { ...d, objects: [...d.objects] }; fn(nd); return nd; }); }

  const selectTool = (t: ToolId) => {
    lastTool = t;
    setTool(t);
    if (t !== "crop") setCropRect(null);
    else setCropRect(r => r ?? insetCropRect(doc.base));
  };

  function onInsert() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      let img: ImageBitmap;
      try {
        const { base } = docRef.current;
        img = await decodeInsert(file, base.width, base.height);
      } catch (e) {
        logger.warn("insert image failed:", e);
        if (alive.current) showToast({ text: "Couldn't open that file as an image.", variant: "critical" });
        return;
      }
      if (!alive.current) { img.close(); return; }
      const cur = docRef.current, { base } = cur;
      const view = stageApi.current?.visibleRect() ?? { x: 0, y: 0, w: base.width, h: base.height };
      const rect = insertRectInView(img.width, img.height, base.width, base.height, view);
      const o: Obj = { id: newId(), type: "image", img, rect, rot: 0, flip: false };
      history.push(cur);
      setDoc(d => ({ ...d, objects: [...d.objects, o], selectedId: o.id }));
      selectTool("select");
    };
    input.click();
  }

  function onReset() {
    pushHistory();
    setDoc({ base: cloneCanvas(originalBase), objects: [], selectedId: null });
    setCropRect(null);
  }

  function applyCrop() {
    if (!cropRect) return;
    const n = normRect(cropRect);
    if (Math.round(n.w) < 1 || Math.round(n.h) < 1) {
      showToast({ text: "The crop area is too small.", variant: "critical" });
      return;
    }
    pushHistory();
    const r = bakeCrop(doc.base, doc.objects, cropRect);
    setDoc({ ...doc, ...r, selectedId: null });
    selectTool("select");
  }
  const selected = useMemo(() => doc.objects.find(o => o.id === doc.selectedId) ?? null, [doc]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!isEditorTarget(e.target, rootRef.current) || isTypingTarget(e.target)) return;
      if (e.key === "Delete" || e.key === "Backspace") {
        if (doc.selectedId) { e.preventDefault(); mutate(d => { d.objects = d.objects.filter(o => o.id !== d.selectedId); d.selectedId = null; }); }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault(); const s = history.undo(doc); if (s) setDoc({ base: s.base, objects: s.objects, selectedId: null });
      } else if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) {
        e.preventDefault(); const s = history.redo(doc); if (s) setDoc({ base: s.base, objects: s.objects, selectedId: null });
      } else if (e.key === "Escape") {
        setDoc(d => ({ ...d, selectedId: null }));
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [doc]);

  useEffect(() => {
    function onViewKey(e: KeyboardEvent) {
      const stage = stageApi.current;
      if (!stage || !isEditorTarget(e.target, rootRef.current) || isTypingTarget(e.target)) return;
      if (e.ctrlKey || e.metaKey) {
        if (e.altKey) return;
        if (e.key === "0" || e.code === "Numpad0") stage.fit();
        else if (e.key === "=" || e.key === "+" || e.code === "NumpadAdd") stage.zoomBy(ZOOM_KEY_STEP);
        else if (e.key === "-" || e.key === "_" || e.code === "NumpadSubtract") stage.zoomBy(1 / ZOOM_KEY_STEP);
        else return;
        e.preventDefault();
        e.stopPropagation();
      } else if (e.key === " " && !e.altKey && !e.shiftKey && stage.setSpace(true)) {
        e.preventDefault();
      }
    }
    function onKeyUp(e: KeyboardEvent) {
      if (e.key === " " && stageApi.current?.setSpace(false)) e.preventDefault();
    }
    const onBlur = () => stageApi.current?.setSpace(false);
    window.addEventListener("keydown", onViewKey, true);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onViewKey, true);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  return (
    <M {...modalProps} size="xxl" onClose={() => { if (!save.saving) modalProps.onClose(); }}>
      <div className="vc-it-root" ref={rootRef} tabIndex={-1}>
        <Toolbar
          tool={tool} setTool={selectTool} onInsert={onInsert}
          canUndo={history.canUndo()} canRedo={history.canRedo()}
          onUndo={() => { const s = history.undo(doc); if (s) setDoc({ base: s.base, objects: s.objects, selectedId: null }); }}
          onRedo={() => { const s = history.redo(doc); if (s) setDoc({ base: s.base, objects: s.objects, selectedId: null }); }}
          doc={doc} setDoc={setDoc} pushHistory={pushHistory}
          onReset={onReset}
        />
        <OptionsStrip tool={tool} style={style} setStyle={setStyle} selected={selected}
          onChangeSelected={() => { rerender(); }} pushHistory={pushHistory}
          cropRect={cropRect} onApplyCrop={applyCrop} onCancelCrop={() => selectTool("select")} />
        <CanvasStage
          doc={doc} tool={tool} style={style}
          onCommit={obj => mutate(d => { d.objects.push(obj); d.selectedId = null; })}
          onMutate={() => rerender()}
          onSelect={id => setDoc(d => ({ ...d, selectedId: id }))}
          onTextRequest={async pt => {
            const text = await promptText({ title: "Add text", placeholder: "Your text", confirmText: "Add" });
            if (!text) return;
            mutate(d => {
              const o: Obj = { id: newId(), type: "text", pos: pt, text, color: style.color, size: style.fontSize };
              d.objects.push(o); d.selectedId = o.id;
            });
          }}
          onErase={id => mutate(d => { d.objects = d.objects.filter(o => o.id !== id); d.selectedId = null; })}
          pushHistory={pushHistory}
          cropRect={cropRect} setCropRect={setCropRect}
          apiRef={stageApi} onZoomChange={setZoom}
        />
        <SizeBar doc={doc} upload={upload} modalProps={modalProps} save={save} zoom={zoom} onFit={() => stageApi.current?.fit()} />
      </div>
    </M>
  );
}
