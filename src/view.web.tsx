import type { HlsSource } from "@videojs/hlsjs-video";
import { Container } from "@videojs/react";
import { Video } from "@videojs/react/video";
import {
	type CSSProperties,
	lazy,
	Suspense,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { usePlayerState } from "./events";
import { getSubtitleFormat, type WebOmniPlayer } from "./player.web";
import { usePlayer } from "./provider.web";
import type { SubtitleAssets } from "./types/subtitles";
import type { OmniViewProps } from "./types/view";

// hls.js is big, only load it when a hls stream is played
const HlsJsVideo = lazy(() =>
	import("@videojs/react/media/hlsjs-video").then((m) => ({
		default: m.HlsJsVideo,
	})),
);

const SubtitleOverlay = ({
	video,
	autoplay,
	assets,
	fonts,
}: {
	// not a ref: the overlay is re-created when the element is swapped (which
	// happens when the tech changes, ie. going from/to hls)
	video: HTMLVideoElement | null;
	autoplay?: boolean;
	assets?: SubtitleAssets;
	fonts?: string[];
}) => {
	const player = usePlayer() as WebOmniPlayer;
	const subtitle = useSyncExternalStore(
		player.subscribeOverlaySubtitle,
		player.getOverlaySubtitle,
		() => null,
	);
	const assetsRef = useRef(assets);
	assetsRef.current = assets;
	const fontsRef = useRef(fonts);
	fontsRef.current = fonts;

	useEffect(() => {
		if (!video || !subtitle) return;
		let renderer: { destroy(): void } | null = null;
		let cancelled = false;
		const attach = (created: { destroy(): void }) => {
			if (cancelled) created.destroy();
			else renderer = created;
		};
		player.beginSubtitleLoad(!!autoplay);
		const loaded = () => {
			if (!cancelled) player.endSubtitleLoad();
		};

		if (getSubtitleFormat(subtitle) === "ass") {
			const jassub = assetsRef.current?.jassub;
			const fonts = fontsRef.current;
			// The video's source resolution (its highest available rendition).
			// jassub uses this as libass' storage size so subtitles stay sharp
			// even while a low-bitrate rendition is playing — otherwise the
			// raster tracks the currently-decoded (possibly tiny) frame size.
			const renditions = player.renditions;
			const videoWidth = Math.max(0, ...renditions.map((r) => r.width));
			const videoHeight = Math.max(0, ...renditions.map((r) => r.height));
			import("jassub")
				.then(async ({ default: JASSUB }) => {
					const instance = new JASSUB({
						video,
						subUrl: subtitle.link,
						...(videoWidth && { videoWidth }),
						...(videoHeight && { videoHeight }),
						...(fonts?.length && { fonts }),
						...(jassub?.workerUrl && { workerUrl: jassub.workerUrl }),
						...(jassub?.wasmUrl && { wasmUrl: jassub.wasmUrl }),
						...(jassub?.modernWasmUrl && {
							modernWasmUrl: jassub.modernWasmUrl,
						}),
						...(jassub?.fontUrl && {
							availableFonts: { "liberation sans": jassub.fontUrl },
							defaultFont: "liberation sans",
						}),
					});
					attach({ destroy: () => instance.destroy() });
					await instance.ready;
					loaded();
				})
				.catch((e) => {
					console.error("[omni] failed to render ass subtitle", e);
					loaded();
				});
		} else {
			const pgs = assetsRef.current?.pgs;
			import("libpgs")
				.then(async ({ PgsRenderer }) => {
					const instance = new PgsRenderer({
						video,
						subUrl: subtitle.link,
						workerUrl:
							pgs?.workerUrl ??
							new URL("libpgs/dist/libpgs.worker.js", import.meta.url).href,
					});
					attach({ destroy: () => instance.dispose() });
					await instance.ready;
					loaded();
				})
				.catch((e) => {
					console.error("[omni] failed to render pgs subtitle", e);
					loaded();
				});
		}

		return () => {
			cancelled = true;
			renderer?.destroy();
			player.endSubtitleLoad();
		};
	}, [video, subtitle, player, autoplay]);

	return null;
};

export const OmniView = ({
	style,
	autoplay,
	subtitleAssets,
}: OmniViewProps & { style: CSSProperties }) => {
	const containerRef = useRef<HTMLDivElement>(null);
	const [video, setVideo] = useState<HTMLVideoElement | null>(null);
	const source = usePlayerState("source");

	const isHls =
		source?.src?.mimeType?.toLowerCase().includes("mpegurl") ||
		source?.src?.uri.split(/[?#]/)[0]?.toLowerCase().endsWith(".m3u8") ||
		false;
	const Tech = isHls ? HlsJsVideo : Video;

	const headersRef = useRef(source?.src?.headers);
	headersRef.current = source?.src?.headers;

	const startTime = source?.startTime;
	const url =
		source && startTime
			? `${source.src.uri}#t=${startTime}`
			: source?.src.uri;
	const hlsSource = useMemo<HlsSource>(
		() => ({
			src: url,
			engine: {
				hlsJs: {
					...(startTime && { startPosition: startTime }),
					xhrSetup: (xhr: XMLHttpRequest) => {
						const headers = headersRef.current;
						if (!headers) return;
						for (const [key, value] of Object.entries(headers)) {
							if (value) xhr.setRequestHeader(key, value);
						}
					},
				},
			},
		}),
		[url, startTime],
	);

	// While casting, the receiver renders subtitles (the player forwards the
	// selection); skip rendering them locally on the idle <video>.
	const castStatus = usePlayerState("castStatus");

	return (
		<Container
			ref={containerRef}
			style={{ position: "relative", ...style }}
		>
			<Suspense>
				<Tech
					ref={setVideo}
					{...(isHls ? { source: hlsSource } : { src: url })}
					autoPlay={autoplay}
					playsInline
					crossOrigin="anonymous"
					style={{ width: "100%", height: "100%", objectFit: "contain" }}
				>
					{(source?.subtitles ?? []).map((subtitle) => (
						<track
							// a reused <track> that is showing reloads as soon as its src
							// changes, before hls.js clears every textTrack's cues on load
							key={`${source?.src.uri}:${subtitle.id}`}
							id={subtitle.id}
							kind="subtitles"
							src={subtitle.link}
							srcLang={subtitle.language}
							label={subtitle.label ?? subtitle.language ?? subtitle.id}
						/>
					))}
				</Tech>
			</Suspense>
			{castStatus !== "connected" && castStatus !== "connecting" && (
				<SubtitleOverlay
					video={video}
					autoplay={autoplay}
					assets={subtitleAssets}
					fonts={source?.fonts}
				/>
			)}
		</Container>
	);
};
