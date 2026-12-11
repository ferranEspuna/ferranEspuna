import { Renderer } from './renderer.js';
import { byId, clampZoom } from './fractal_common.js';
import { TRACKS, addSample, createTake, compileTake, playbackDuration } from './motion.js';
import { canEncodeVideo, encodeVideo } from './video.js';

const PRESETS = {
    view: { size: '1920', shape: 'view', duration: '10' },
    reel: { size: '1920', shape: 'portrait', duration: '15' },
    feed: { size: '1350', shape: 'feed', duration: '10' },
    square: { size: '1080', shape: 'square', duration: '10' },
    landscape: { size: '1920', shape: 'landscape', duration: '15' },
    '4k': { size: '3840', shape: 'landscape', duration: '15' },
};

const fmt = value => Number(value.toFixed(1));

export function exportDimensions(edge, shape, canvas) {
    const ratio = { square: 1, feed: 4 / 5, landscape: 16 / 9, portrait: 9 / 16 }[shape] || canvas.width / canvas.height;
    return ratio >= 1 ? [edge, Math.max(2, Math.round(edge / ratio / 2) * 2)]
        : [Math.max(2, Math.round(edge * ratio / 2) * 2), edge];
}

export function setupExports({ renderers, uniforms, name, readMotion, writeMotion, motionUniforms, subscribeMotion }) {
    byId('exportSection').hidden = false;
    const settings = byId('exportSettings'), status = byId('exportStatus'), link = byId('exportDownload');
    const liveBar = byId('exportLiveBar'), liveText = byId('exportLiveText'), liveDot = byId('exportLiveDot');
    let downloadUrl, savedTake, stopAction, startNowAction;
    let busy = false, phase = '', canceled = false, durationTouched = false, smoothDirty = false;
    function replacementTracks() {
        return TRACKS.filter(key => byId(`replace${key[0].toUpperCase()}${key.slice(1)}`).checked);
    }
    function setStatus(text) {
        status.textContent = text;
        if (!liveBar.hidden) liveText.textContent = text;
    }
    function showLiveBar({ text, recording = false, startNow = false, stopLabel = '', cancel = true }) {
        liveBar.hidden = false;
        liveDot.hidden = !recording;
        liveText.textContent = text;
        byId('exportStartNow').hidden = !startNow;
        byId('exportStop').hidden = !stopLabel;
        if (stopLabel) byId('exportStop').textContent = stopLabel;
        byId('exportCancel').hidden = !cancel;
    }
    function hideLiveBar() {
        liveBar.hidden = true;
        liveDot.hidden = true;
        byId('exportStartNow').hidden = true;
        byId('exportStop').hidden = true;
        byId('exportCancel').hidden = true;
    }
    function updateSummary() {
        const panel = byId('exportPanel').value;
        const edge = Number(byId('exportSize').value);
        const [width, height] = exportDimensions(edge, byId('exportShape').value, renderers[panel].canvas);
        const fps = Number(byId('exportFps').value);
        const live = byId('exportMotion').value === 'live';
        const loop = byId('exportLoop').checked;
        if (edge > 3840) {
            byId('exportSummary').textContent = `Output: ${width} × ${height} (PNG only; choose up to 3840 px for video).`;
            return;
        }
        if (live && savedTake) {
            const total = loop ? savedTake.duration * 2 : savedTake.duration;
            const timing = loop ? `${fmt(total)} s (${fmt(savedTake.duration)} s forward + reverse)` : `${fmt(total)} s`;
            byId('exportSummary').textContent = `Saved take: ${timing} · Exports at ${width} × ${height} · ${fps} fps without markers or orbits.`;
            return;
        }
        const selected = Number(byId('exportDuration').value);
        const timing = live
            ? (loop ? `up to ${fmt(selected / 2)} s → ${fmt(selected)} s loop` : `up to ${fmt(selected)} s`)
            : (loop ? `${fmt(selected)} s slow zoom (forward + reverse)` : `${fmt(selected)} s slow zoom`);
        byId('exportSummary').textContent = `Output: ${width} × ${height} · ${timing} · ${fps} fps · Clean render without markers or orbits.`;
    }
    function updateButtons() {
        const live = byId('exportMotion').value === 'live';
        const hasTake = Boolean(savedTake);
        const canVideo = canEncodeVideo();
        const videoBtn = byId('exportVideo');
        videoBtn.hidden = !live;
        videoBtn.textContent = hasTake ? 'Record new take' : 'Record live';
        byId('exportPreview').disabled = live && !hasTake;
        byId('exportRender').disabled = !canVideo || (live && !hasTake);
        byId('exportReplaceSection').hidden = !(live && hasTake);
        byId('exportReplace').disabled = !hasTake;
        byId('exportOverdub').disabled = !hasTake || !replacementTracks().length;
        updateSummary();
    }
    function applyPreset(applyDuration) {
        const preset = PRESETS[byId('exportPreset').value];
        const custom = !preset;
        byId('exportSizeLabel').hidden = !custom;
        byId('exportShapeLabel').hidden = !custom;
        if (preset) {
            byId('exportSize').value = preset.size;
            byId('exportShape').value = preset.shape;
            if (applyDuration && !durationTouched) byId('exportDuration').value = preset.duration;
        }
        updateButtons();
    }
    if (!canEncodeVideo()) {
        const support = byId('videoSupport');
        support.hidden = false;
        support.textContent = 'Frame-by-frame video needs WebCodecs (current Chrome or Edge over HTTPS or localhost). You can still record and preview motion and save PNG images here.';
    }
    function download(blob, filename) {
        if (!blob || !blob.size) throw new Error('The export was empty. Try a smaller resolution.');
        if (downloadUrl) URL.revokeObjectURL(downloadUrl);
        downloadUrl = URL.createObjectURL(blob);
        link.href = downloadUrl;
        link.download = filename;
        link.textContent = `Download ${filename}`;
        link.hidden = false;
        link.click();
    }
    function makeRenderer(video) {
        const panel = byId('exportPanel').value;
        const edge = Number(byId('exportSize').value);
        if (video && edge > 3840) throw new Error('Choose up to 3840 px for video. 7680 px is available for PNG images.');
        const source = renderers[panel];
        const [width, height] = exportDimensions(edge, byId('exportShape').value, source.canvas);
        const gl = source.gl, viewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
        const limit = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
        if (width > Math.min(limit, viewport[0]) || height > Math.min(limit, viewport[1])) {
            throw new Error('This resolution exceeds your graphics device’s limit. Choose a smaller size.');
        }
        const renderer = new Renderer(document.createElement('canvas'), source.source);
        renderer.resize(width, height);
        if (renderer.gl.drawingBufferWidth !== width || renderer.gl.drawingBufferHeight !== height) {
            renderer.destroy();
            throw new Error('The requested canvas size is unavailable. Choose a smaller resolution.');
        }
        return { renderer, panel, width, height, basename: `${name}-${panel}-${width}x${height}` };
    }
    function draw(renderer, values) {
        renderer.render({ ...values, u_hide_overlays: 1, u_show_path: 0, u_path_length: 0 });
        if (renderer.gl.isContextLost() || renderer.gl.getError() !== renderer.gl.NO_ERROR) {
            throw new Error('The graphics device could not render this export. Try a smaller resolution.');
        }
    }
    function syncTakeEffects(take) {
        const updated = structuredClone(take);
        updated.loop = byId('exportLoop').checked;
        if (smoothDirty) {
            const smooth = Number(byId('exportSmooth').value);
            for (const key of TRACKS) updated.tracks[key].effects.smooth = smooth;
            smoothDirty = false;
        }
        return updated;
    }
    function buildSlowZoomTake() {
        const values = readMotion();
        const loop = byId('exportLoop').checked;
        const selected = Number(byId('exportDuration').value);
        const duration = loop ? selected / 2 : selected;
        const take = createTake(values, duration, { smooth: Number(byId('exportSmooth').value), loop });
        const panel = byId('exportPanel').value === 'main' ? 0 : 1;
        const endZoom = [...values.zoom];
        endZoom[panel] = Math.log(clampZoom(Math.exp(endZoom[panel]) / 4));
        addSample(take.tracks.zoom, duration, endZoom);
        return take;
    }
    function focusPanel() {
        byId(`window-${byId('exportPanel').value}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    async function renderVideo(take) {
        phase = 'render';
        stopAction = () => { canceled = true; };
        showLiveBar({ text: 'Preparing frame-by-frame video…', cancel: true });
        setStatus('Preparing frame-by-frame video…');
        await new Promise(resolve => setTimeout(resolve, 0));
        if (canceled) return;
        const { renderer, panel, width, height, basename } = makeRenderer(true);
        try {
            const fps = Number(byId('exportFps').value);
            const totalDuration = playbackDuration(take);
            const playback = compileTake(take);
            const blob = await encodeVideo({
                canvas: renderer.canvas, fps, duration: totalDuration,
                draw: time => draw(renderer, motionUniforms(panel, playback(time))),
                canceled: () => canceled,
                progress: (done, total) => setStatus(`Rendering ${width} × ${height} · ${done} / ${total} frames · ${fps} fps`),
            });
            if (!blob) return;
            download(blob, `${basename}-${fps}fps.webm`);
            const frames = Math.max(1, Math.round(totalDuration * fps));
            status.textContent = `Video ready: ${width} × ${height} · ${frames} frames · ${fps} fps.${savedTake ? ' Saved take stays ready to preview or export in another format.' : ''}`;
        } finally { renderer.destroy(); }
    }
    function captureMotion(previous, selected) {
        phase = 'armed';
        const loop = previous ? previous.loop : byId('exportLoop').checked;
        const selectedDuration = Number(byId('exportDuration').value);
        const duration = previous ? previous.duration : (loop ? selectedDuration / 2 : selectedDuration);
        const base = previous && compileTake({ ...previous, loop: false });
        if (base) writeMotion(base(0), true);
        const initial = readMotion();
        const smooth = Number(byId('exportSmooth').value);
        const take = previous ? structuredClone(previous) : createTake(initial, duration, { smooth, loop });
        for (const key of selected) take.tracks[key] = { samples: [], effects: { smooth } };
        let start = 0, frame, timer, unsubscribe, started = false, done = false;
        const elapsed = () => Math.min(duration, (performance.now() - start) / 1000);
        const sample = time => {
            const values = readMotion();
            for (const key of selected) addSample(take.tracks[key], time, values[key]);
        };
        focusPanel();
        const readyText = previous
            ? `Ready to re-record ${selected.join(', ')} (${fmt(duration)} s) — move a control or click Start now.`
            : `Ready (${fmt(duration)} s${loop ? ` → ${fmt(duration * 2)} s loop` : ''}) — pan, zoom, or move a point to start.`;
        showLiveBar({ text: readyText, recording: true, startNow: true, cancel: true });
        status.textContent = readyText;
        return new Promise((resolve, reject) => {
            const finish = (discard = false, error) => {
                if (done) return;
                done = true;
                cancelAnimationFrame(frame);
                clearTimeout(timer);
                unsubscribe?.();
                if (discard) { canceled = true; resolve(null); return; }
                if (error) { reject(error); return; }
                if (!started) { canceled = true; resolve(null); return; }
                const time = Math.max(.001, elapsed());
                sample(time);
                // A partial replacement must never truncate the untouched tracks.
                take.duration = previous ? duration : time;
                for (const key of selected) addSample(take.tracks[key], take.duration, readMotion()[key]);
                resolve(take);
            };
            const begin = (fromInteraction = false) => {
                if (started || done) return;
                started = true;
                phase = 'capture';
                start = performance.now();
                for (const key of selected) addSample(take.tracks[key], 0, initial[key]);
                if (fromInteraction) {
                    const current = readMotion();
                    for (const key of selected) addSample(take.tracks[key], 0.0001, current[key]);
                }
                showLiveBar({ text: `Recording · 0.0 / ${fmt(duration)} s`, recording: true, stopLabel: 'Stop and save', cancel: true });
                function tick() {
                    if (done) return;
                    try {
                        const time = elapsed();
                        if (base) {
                            const values = readMotion(), replay = base(time);
                            for (const key of TRACKS) if (!selected.includes(key)) values[key] = replay[key];
                            writeMotion(values);
                        }
                        sample(time);
                        const label = previous ? `Re-recording ${selected.join(', ')}` : 'Recording';
                        const loopHint = !previous && loop ? ` → ${fmt(time * 2)} s loop` : '';
                        setStatus(`${label} · ${time.toFixed(1)} / ${fmt(duration)} s${loopHint}`);
                        if (time >= duration) finish();
                        else frame = requestAnimationFrame(tick);
                    } catch (error) { finish(false, error); }
                }
                frame = requestAnimationFrame(tick);
                timer = setTimeout(() => finish(), duration * 1000);
            };
            startNowAction = () => begin(false);
            stopAction = discard => finish(discard);
            unsubscribe = subscribeMotion(() => {
                if (done) return;
                if (!started) begin(true);
                else sample(elapsed());
            });
        });
    }
    async function preview(take) {
        phase = 'preview';
        const total = playbackDuration(take), playback = compileTake(take), original = readMotion();
        const start = performance.now();
        focusPanel();
        showLiveBar({ text: `Preview · 0.0 / ${fmt(total)} s`, stopLabel: 'Stop preview', cancel: false });
        try {
            await new Promise((resolve, reject) => {
                let frame;
                stopAction = discard => { canceled = Boolean(discard); cancelAnimationFrame(frame); resolve(); };
                function tick(now) {
                    try {
                        const time = Math.min(total, (now - start) / 1000);
                        writeMotion(playback(time), true);
                        setStatus(`Preview · ${time.toFixed(1)} / ${fmt(total)} s${take.loop ? ' (reverse loop)' : ''}`);
                        if (time >= total) resolve();
                        else frame = requestAnimationFrame(tick);
                    } catch (error) { reject(error); }
                }
                frame = requestAnimationFrame(tick);
            });
        } finally { writeMotion(original, true); }
        if (!canceled) status.textContent = 'Preview finished.';
    }
    async function run(action) {
        if (busy) return;
        busy = true;
        canceled = false;
        settings.disabled = true;
        status.textContent = 'Preparing…';
        try {
            if (action === 'image') {
                phase = 'image';
                stopAction = () => { canceled = true; };
                showLiveBar({ text: 'Rendering PNG…', cancel: true });
                await new Promise(resolve => setTimeout(resolve, 0));
                const { renderer, panel, width, height, basename } = makeRenderer(false);
                try {
                    draw(renderer, structuredClone(uniforms(panel)));
                    const blob = await new Promise(resolve => renderer.canvas.toBlob(resolve, 'image/png'));
                    if (!canceled) {
                        download(blob, `${basename}.png`);
                        status.textContent = `PNG ready: ${width} × ${height} pixels.`;
                    }
                } finally { renderer.destroy(); }
                return;
            }
            if (action === 'new') {
                const take = await captureMotion(null, TRACKS);
                if (!take) return;
                savedTake = take;
                smoothDirty = false;
                const total = playbackDuration(savedTake);
                status.textContent = `Take saved (${fmt(total)} s${savedTake.loop ? ' seamless loop' : ''}). Preview it, adjust settings, or click Export WebM.`;
                return;
            }
            if (action === 'overdub') {
                const selected = replacementTracks();
                if (!savedTake || !selected.length) throw new Error('Select at least one movement to re-record.');
                const original = readMotion();
                const take = await captureMotion(savedTake, selected);
                if (!take) { writeMotion(original, true); return; }
                savedTake = take;
                smoothDirty = false;
                status.textContent = `Updated ${selected.join(', ')}. Click Preview to check it or Export WebM to render.`;
                return;
            }
            const isZoom = byId('exportMotion').value === 'zoom';
            const take = isZoom ? buildSlowZoomTake() : (savedTake && (savedTake = syncTakeEffects(savedTake)));
            if (!take) throw new Error('Record a take first.');
            if (action === 'preview') await preview(take);
            else {
                if (Number(byId('exportSize').value) > 3840) throw new Error('Choose up to 3840 px for video. 7680 px is available for PNG images.');
                await renderVideo(take);
            }
        } catch (error) {
            status.textContent = `Export failed: ${error.message}${savedTake ? ' Your saved motion is still available.' : ''}`;
        } finally {
            if (canceled) status.textContent = `Canceled.${savedTake ? ' Previous saved take is still available.' : ''}`;
            stopAction = undefined;
            startNowAction = undefined;
            phase = '';
            settings.disabled = false;
            hideLiveBar();
            busy = false;
            updateButtons();
        }
    }
    for (const [id, action] of Object.entries({ exportImage: 'image', exportVideo: 'new', exportRender: 'render', exportPreview: 'preview', exportOverdub: 'overdub' })) {
        byId(id).addEventListener('click', () => run(action));
    }
    for (const key of TRACKS) byId(`replace${key[0].toUpperCase()}${key.slice(1)}`).addEventListener('change', updateButtons);
    byId('exportPreset').addEventListener('change', () => applyPreset(true));
    byId('exportDuration').addEventListener('change', () => { durationTouched = true; updateButtons(); });
    byId('exportSmooth').addEventListener('change', () => { smoothDirty = true; updateButtons(); });
    byId('exportLoop').addEventListener('change', () => {
        if (savedTake) savedTake.loop = byId('exportLoop').checked;
        updateButtons();
    });
    for (const id of ['exportPanel', 'exportSize', 'exportShape', 'exportMotion', 'exportFps']) {
        byId(id).addEventListener('change', updateButtons);
    }
    byId('exportStartNow').addEventListener('click', () => startNowAction?.());
    byId('exportStop').addEventListener('click', () => stopAction?.(false));
    byId('exportCancel').addEventListener('click', () => stopAction?.(true));
    document.addEventListener('visibilitychange', () => {
        if (document.hidden && (phase === 'capture' || phase === 'preview')) stopAction?.(true);
    });
    window.addEventListener('pagehide', () => {
        stopAction?.(true);
        if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    });
    applyPreset(false);
}
