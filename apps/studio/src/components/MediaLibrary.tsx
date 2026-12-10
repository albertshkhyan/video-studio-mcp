import { useEffect, useState } from "react";
import { fileUrl } from "../api";
import { bytes, shortTime } from "../format";
import { useStudio } from "../store";
import type { AssetView } from "../types";

export const ASSET_MIME = "application/x-video-studio-asset";

/** Add an asset at the playhead on the first unlocked track of its kind, making one if needed. */
export async function addAssetToTimeline(asset: AssetView, at: number, trackId?: string): Promise<void> {
  const state = useStudio.getState();
  const kind = asset.kind === "audio" ? "audio" : "video";
  let target = trackId ?? state.timeline?.tracks.find((t) => t.kind === kind && !t.flags.locked)?.track_id;
  if (!target) {
    const created = await state.edit<{ track_id?: string; track?: { track_id: string } }>("create_track", { kind });
    target = created?.track_id ?? created?.track?.track_id;
    if (!target) return;
  }
  await useStudio.getState().edit("add_clip", { track_id: target, asset_id: asset.asset_id, start: at });
}

export function MediaLibrary() {
  const assets = useStudio((s) => s.assets);
  const selection = useStudio((s) => s.selection);
  const [paths, setPaths] = useState("");
  const [importing, setImporting] = useState(false);

  const doImport = async () => {
    const list = paths
      .split(/\n/)
      .map((p) => p.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
    if (!list.length) return;
    setImporting(true);
    const data = await useStudio.getState().edit<{ imported: AssetView[]; failed?: Array<{ path: string; error: string }> }>("import_media", { paths: list }, { checkRevision: false });
    setImporting(false);
    if (!data) return;
    if (data.failed?.length) useStudio.getState().toast("error", `${data.failed.length} file(s) not imported: ${data.failed.map((f) => f.error).join("; ")}`);
    if (data.imported.length) {
      useStudio.getState().toast("info", `Imported ${data.imported.length} file(s).`);
      setPaths("");
    }
  };

  return (
    <div className="media">
      <form
        className="import"
        onSubmit={(e) => {
          e.preventDefault();
          void doImport();
        }}
      >
        <textarea value={paths} onChange={(e) => setPaths(e.target.value)} placeholder="Absolute paths of files to import, one per line" rows={2} spellCheck={false} />
        <button type="submit" disabled={importing || !paths.trim()}>
          {importing ? "Importing…" : "Import"}
        </button>
      </form>
      {assets.length === 0 && <p className="muted pad">No media yet. Paste file paths above; files must be inside the server's allowed folders.</p>}
      <ul className="asset-list">
        {assets.map((a) => (
          <AssetRow key={a.asset_id} asset={a} selected={selection?.kind === "asset" && selection.id === a.asset_id} />
        ))}
      </ul>
    </div>
  );
}

function AssetRow({ asset, selected }: { asset: AssetView; selected: boolean }) {
  const thumb = useStudio((s) => s.thumbnails[asset.asset_id]);
  useEffect(() => {
    if (asset.kind !== "audio" && asset.status === "online") useStudio.getState().ensureThumbnail(asset.asset_id);
  }, [asset.asset_id, asset.kind, asset.status]);

  return (
    <li
      className={`asset ${selected ? "selected" : ""}`}
      draggable={asset.status === "online"}
      onDragStart={(e) => {
        e.dataTransfer.setData(ASSET_MIME, asset.asset_id);
        e.dataTransfer.effectAllowed = "copy";
      }}
      onClick={() => useStudio.getState().select({ kind: "asset", id: asset.asset_id })}
      onDoubleClick={() => void addAssetToTimeline(asset, useStudio.getState().playhead)}
      title="Drag onto the timeline, or double-click to add at the playhead"
    >
      <div className={`thumb ${asset.kind}`}>
        {thumb ? <img src={fileUrl(thumb)} alt="" loading="lazy" /> : <span>{asset.kind === "audio" ? "♪" : asset.kind === "image" ? "▣" : "▶"}</span>}
      </div>
      <div className="asset-info">
        <div className="name">{asset.name}</div>
        <div className="muted small">
          {asset.duration_seconds !== null ? shortTime(asset.duration_seconds) : "still"}
          {asset.video ? ` · ${asset.video.width}×${asset.video.height}` : ""} · {bytes(asset.size_bytes)}
        </div>
        <div className="chips">
          {asset.status !== "online" && <span className="chip bad">{asset.status}</span>}
          {asset.proxy && <span className="chip">proxy</span>}
          {asset.video?.has_alpha && <span className="chip">alpha</span>}
          {asset.origin && <span className="chip" title={`From ${asset.origin.producer}`}>{asset.origin.role ?? asset.origin.producer}</span>}
          {asset.license?.spdx && <span className="chip">{asset.license.spdx}</span>}
        </div>
      </div>
    </li>
  );
}
