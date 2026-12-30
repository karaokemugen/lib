import { encode as encodeCoverImage } from '@hiogawa/flac-picture';
import { randomUUID } from 'crypto';
import { execa, type ResultPromise } from 'execa';
import { existsSync } from 'fs';
import { appendFile, readFile, unlink } from 'fs/promises';
import { constants as osConstants, setPriority } from 'os';
import { basename, extname, join, resolve } from 'path';

import { getState } from '../../utils/state.js';
import {
	FFmpegBlackdetectLine,
	FFmpegEncodingOptions,
	FFmpegHardsubOptions,
	FFmpegProgress,
	FFmpegSilencedetectLine,
} from '../types/ffmpeg.js';
import { MediaInfo, MediaInfoWarning } from '../types/kara.js';
import { resolvedPath } from './config.js';
import {
	audioVbrParamsMap,
	crfStartValueMap,
	getEncoderMap,
	loudnormRegexp,
	supportedFiles,
	videoEncoderParamMap,
} from './constants.js';
import { ErrorKM } from './error.js';
import {
	ffmpegParseAttachmentsInfo,
	ffmpegParseAudioInfo,
	ffmpegParseBlackdetect,
	ffmpegParseDuration,
	ffmpegParseLoudnorm,
	ffmpegParseProgressLine,
	ffmpegParseSilencedetect,
	ffmpegParseSubtitleInfo,
	ffmpegParseVideoInfo,
} from './ffmpeg.parser.js';
import { fileRequired, replaceExt } from './files.js';
import logger from './logger.js';

const service = 'FFmpeg';

let ffmpegCapabilitiesCached: string | null = null;

const getFFmpegCapabilities = async () => {
	if (ffmpegCapabilitiesCached) return ffmpegCapabilitiesCached;
	ffmpegCapabilitiesCached = (await execa(getState().binPath.ffmpeg, ['-codecs', '-formats'])).stdout;
	return ffmpegCapabilitiesCached;
};

async function ffmpeg(args: string[], onProgress?: (progressInfo: FFmpegProgress) => void) {
	const ffmpegProcess = execa(getState().binPath.ffmpeg, args, {
		encoding: 'utf8',
	});
	const processIndex = activeEncodingProcesses.push(ffmpegProcess);
	try {
		setPriority(ffmpegProcess.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
	}
	catch(err) { 
		// Not fatal 
	}
	ffmpegProcess.stderr.on('data', data => {
		// Progress updates
		const progressInfo = ffmpegParseProgressLine(data?.toString());
		if (progressInfo?.timeSeconds) {
			onProgress &&
				onProgress({
					...progressInfo,
				});
		}
	});
	try {
		const ffmpegResult = await ffmpegProcess;
		activeEncodingProcesses.splice(processIndex, 1);
		return ffmpegResult;
	} catch (e) {
		activeEncodingProcesses.splice(processIndex, 1);
		if (e.isForcefullyTerminated === true) {
			throw new ErrorKM('MEDIA_ENCODING_ABORTED');
		} else {
			throw e;
		}
	}
}

export async function createHardsub(
	mediaPath: string,
	assPathParam: string,
	fontsDirParam: string,
	outputFile: string,
	loudnorm: string,
	encodingOptions?: FFmpegHardsubOptions,
	metadata?: {
		// all mp4 meta tags allowed here
		[key: string]: string | undefined;

		title?: string;
		comment?: string;
	}
) {
	const escapePath = (filePath: string) => filePath.replaceAll('\\', '/').replaceAll(':', '\\:').replaceAll("'", "'\\\\\\''")

	const assPath = assPathParam ? escapePath(assPathParam) : null;
	const fontsDir = escapePath(fontsDirParam);
	const ffmpegCapabilities = await getFFmpegCapabilities();
	const aacEncoder = ffmpegCapabilities.includes('libfdk_aac')
		? 'libfdk_aac'
		: ffmpegCapabilities.includes('aac_at')
			? 'aac_at'
			: 'aac';
	if (encodingOptions.audioCodec === 'aac')
		encodingOptions.audioCodec = aacEncoder;

	const metadataParams = metadata
		? metadata &&
		Object.keys(metadata)
			.filter(key => metadata[key])
			.map(key => ['-metadata', `${key}="${metadata[key]}"`])
			.flatMap(params => params)
		: [];

	if (!loudnormRegexp.test(loudnorm)) {
		throw new Error(`Invalid loudnorm value for ${mediaPath}: "${loudnorm}"`);
	}
	const [input_i, input_tp, input_lra, input_thresh, target_offset] =
		loudnorm.split(',');
	const isAudioFile = supportedFiles.audio.includes(
		extname(mediaPath).slice(1)
	);
	let ffmpegParams: Array<string>;

	try {
		const videoResolution = {
			width: encodingOptions?.maxResolution?.width || 1920,
			height: encodingOptions?.maxResolution?.height || 1080,
		};
		const commonFFmpegParams = [
			'-y',
			'-nostdin',
			'-i',
			mediaPath,
			'-c:a',
			encodingOptions?.audioCodec || aacEncoder,
			'-b:a',
			encodingOptions?.audioBitrate || '320k',
			'-vbr', // Overrides b:a when using compatible lib like libfdk_aac
			'5',
			'-global_quality:a', // Overrides b:a when using aac_at (macos)
			'14',
			'-ac', // Two channel stereo
			'2',
			'-ar', // Resample to common 44100 Hz
			'44100',
			'-c:v',
			encodingOptions?.videoCodec || 'libx264',
			'-pix_fmt',
			encodingOptions?.videoColorSpace || 'yuv420p',
			'-af',
			`loudnorm=measured_i=${input_i}:measured_tp=${input_tp}:measured_lra=${input_lra}:measured_thresh=${input_thresh}:linear=true:offset=${target_offset}:lra=15:i=-15`,
			'-preset',
			'slow',
			'-movflags', '+faststart', // .mp4 .m4v .m4a .mov
			'-cues_to_front', '1', // .mkv .webm
			'-shortest',
			...(encodingOptions?.additionalFfmpegParameters?.split(" ") || []),
			...metadataParams,
		];
		if (isAudioFile) {
			let cover: string;
			try {
				cover = await extractCover(mediaPath);
			} catch (err) {
				if (!err?.message?.includes('does not contain any stream')) throw err;
				logger.warn(`No cover art found in ${mediaPath}, using blank frame for hardsub generation`, { service, obj: err });
				cover = await createBlankCoverImage(mediaPath, videoResolution);
			}
			ffmpegParams = [
				'-r',
				encodingOptions?.videoFramerate ? String(encodingOptions?.videoFramerate) : '30',
				'-i',
				cover,
				...commonFFmpegParams,
				'-vf',
				`loop=loop=-1:size=1,scale=(iw*sar)*min(${videoResolution.width}/(iw*sar)\\,${videoResolution.height}/ih):ih*min(${videoResolution.width}/(iw*sar)\\,${videoResolution.height}/ih), pad=${videoResolution.width}:${videoResolution.height}:(${videoResolution.width}-iw*min(${videoResolution.width}/iw\\,${videoResolution.height}/ih))/2:(${videoResolution.height}-ih*min(${videoResolution.width}/iw\\,${videoResolution.height}/ih))/2,subtitles='${assPath}':fontsdir='${fontsDir}'`,
				outputFile,
			];
			logger.debug(
				`ffmpeg hardsub generation command: ${ffmpegParams.join(" ")}`,
				{ service }
			);
			await ffmpeg(ffmpegParams);
			// If unlink fails it'll be caught by find-remove tmp dir. Probably.
			await unlink(cover).catch(() => { });
		} else {
			const maxResolutionFilter = encodingOptions?.maxResolution?.width ? `scale='min(${videoResolution.width},iw)':'min(${videoResolution.height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2` : '';
			ffmpegParams = [
				...commonFFmpegParams,
				assPath || maxResolutionFilter ? '-vf' : null,
				assPath ? `subtitles='${assPath}':fontsdir='${fontsDir}',${maxResolutionFilter}${encodingOptions?.videoFramerate ? ',fps=' + encodingOptions.videoFramerate : ''}` : maxResolutionFilter || null,
				outputFile,
			].filter(x => !!x);
			logger.debug(
				`ffmpeg hardsub generation command: ${ffmpegParams.join(" ")}`,
				{ service }
			);
			await ffmpeg(ffmpegParams);
		}
	} catch (e) {
		// Delete failed file so it won't block further generation
		if (existsSync(outputFile)) {
			logger.info(
				`ffmpeg command failed, deleting incomplete file ${outputFile}`,
				{
					service,
					ffmpegParams: ffmpegParams?.join(" ")
				}
			);
			await unlink(outputFile);
		}
		throw e;
	}
}

export async function extractCover(musicfile: string, fileExtension = 'bmp') {
	const cover = resolve(resolvedPath('Temp'), `${basename(musicfile)}.${fileExtension}`);
	await ffmpeg([
		'-y',
		'-nostdin',
		'-i',
		musicfile,
		cover,
	]);
	return cover;
}

export async function createBlankCoverImage(audiofile: string, resolution: { width: number, height: number }, fileExtension = 'bmp') {
	const cover = resolve(resolvedPath('Temp'), `${basename(audiofile)}.${fileExtension}`);
	await ffmpeg([
		'-y',
		'-nostdin',
		'-f',
		'lavfi',
		'-i',
		`color=c=black:s=${resolution.width}x${resolution.height}`,
		'-frames:v',
		'1',
		cover,
	]);
	return cover;
}

export async function removeSubtitles(source: string, dest: string) {
	await ffmpeg([
		'-y',
		'-i', source,
		'-c', 'copy',
		'-sn', // No subtitle streams
		dest
	]);
}

export async function replaceAudioTrack(source: string, audioFile: string, dest: string, flags?: { resetTimestamp?: boolean }) {
	try {
		await ffmpeg([
			'-y',
			...(flags?.resetTimestamp ? ['-fflags', '+genpts'] : []), // Fill missing timestamp for video
			'-i', source,
			'-i', audioFile,
			'-c', 'copy', // Copy all stream, do not transcode
			'-map', '0:v:0', // Map first input as video track
			'-map', '1:a:0', // Map second input as audio track
			dest
		]);
	} catch (e) {
		if (!flags?.resetTimestamp && e?.message?.includes('unknown timestamp')) {
			return await replaceAudioTrack(source, audioFile, dest, { resetTimestamp: true });
		}
		throw e;
	}
}

export async function extractSubtitles(videofile: string, extractfile: string) {
	await ffmpeg(['-y', '-i', videofile, extractfile]);

	// Verify if the subfile exists. If it doesn't, it means ffmpeg didn't extract anything
	return fileRequired(extractfile);
}

export async function webOptimize(source: string, destination: string, onProgress?: (progressInfo: FFmpegProgress) => void) {
	try {
		return await encodeMedia({
			audioCodec: 'copy',
			videoCodec: 'copy',
			sourceFile: source,
			destFile: destination,
			removeEmbeddedSubtitles: true,
		}, onProgress);
	} catch (err) {
		logger.error(`Video ${source} could not be faststarted`, {
			service,
			obj: err,
		});
		throw err;
	}
}

export async function getLoudnorm(mediafile: string, onProgress?: (progressInfo: FFmpegProgress) => void) {
	return ffmpeg([
			'-i', mediafile,
			'-vn',
			'-af', 'loudnorm=print_format=json',
			'-f', 'null',
			'-',
	], onProgress);
}

export async function getAllffmpegData(mediafile: string, onProgress?: (progressInfo: FFmpegProgress) => void) {
	return ffmpeg(
		[
			'-i', mediafile,
			'-c', 'copy', // Speed up by not reading the entire stream(s)
			'-f', 'null',
			'-'
		],
		onProgress
	);
}


export async function getMediaInfo(
	mediafile: string,
	computeLoudnorm = true,
	onProgress?: (progressInfo: FFmpegProgress) => void
): Promise<MediaInfo> {
	try {
		logger.info(`Analyzing ${mediafile}`, { service });
		const ffmpegExecResult = await getAllffmpegData(mediafile, onProgress);

		let error = false;
		const outputArraySpaceSplitted = ffmpegExecResult.stderr.split(' ');
		const outputArrayNewlineSplitted = ffmpegExecResult.stderr.split('\n');
		logger.debug(
			`ffmpeg output lines count: ${outputArrayNewlineSplitted?.length}`,
			{ service, obj: { ffmpegExecResult } }
		);
		const videoInfo = ffmpegParseVideoInfo(outputArraySpaceSplitted);
		const audioInfo = ffmpegParseAudioInfo(outputArraySpaceSplitted);
		const subtitleInfo = ffmpegParseSubtitleInfo(outputArraySpaceSplitted);
		const attachmentsInfo = ffmpegParseAttachmentsInfo(outputArraySpaceSplitted);
		const duration = ffmpegParseDuration(outputArraySpaceSplitted);
		if (!duration) {
			error = true;
		}

		let loudnormString: string = undefined;
		if (computeLoudnorm && audioInfo) {
			const loudnormResult = await getLoudnorm(mediafile, onProgress);
			loudnormString = ffmpegParseLoudnorm(loudnormResult.stderr.split(/[\n\r]/))
		}

		let mediaType: 'audio' | 'video';
		if (supportedFiles.audio.some(extension => mediafile.endsWith(extension)))
			mediaType = 'audio';
		else if (
			supportedFiles.video.some(extension => mediafile.endsWith(extension))
		)
			mediaType = 'video';
		else {
			logger.error(
				`Could not determine mediaType (audio or video) for file: ${mediafile}`,
				{ service, obj: { ffmpegExecResult } }
			);
			mediaType =
				videoInfo.isPicture || !videoInfo.videoResolution ? 'audio' : 'video'; // Fallback
		}

		const mediaWarnings: Array<MediaInfoWarning> = [];
		const isUsingFFmpegAacEncoder =
			audioInfo?.audioCodec === 'aac' &&
			(await detectFFmpegAacEncoder(mediafile));
		if (isUsingFFmpegAacEncoder) mediaWarnings.push('LIBAVCODEC_ENCODER');

		if (subtitleInfo.hasEmbeddedSubtitles === true) mediaWarnings.push('HAS_EMBEDDED_SUBTITLES');
		if (attachmentsInfo.hasAttachments === true) mediaWarnings.push('HAS_ATTACHMENTS');
		if (videoInfo.isH264Baseline === true) mediaWarnings.push('H264_BASELINE_PROFILE');
		// Test for unsupported cover image to container combination
		if (mediaType === 'audio' && /Unknown attached picture mimetype|Unknown cover type|Could not find codec parameters for stream \d+ \(Video: /.test(ffmpegExecResult.stderr)) mediaWarnings.push('UNSUPPORTED_COVER_ART');
		
		const mediaInfo: MediaInfo = {
			duration: Math.floor(duration),
			loudnorm: loudnormString,
			error,
			filename: basename(mediafile),
			mediaType,
			warnings: mediaWarnings,

			...videoInfo,
			...audioInfo,
			...subtitleInfo,
			...attachmentsInfo,
		};
		logger.debug('Finished parsing ffmpeg output', {
			service,
			obj: { mediaInfo },
		});
		return mediaInfo;
	} catch (err) {
		logger.warn(`Video ${mediafile} probe error`, {
			service,
			obj: err,
		});
		return {
			duration: 0,
			loudnorm: '',
			error: true,
			filename: basename(mediafile),
		};
	}
}

export async function computeMediaTrimData(mediafile: string, onProgress?: (progressInfo: FFmpegProgress) => void) {
	logger.info(`Detecting silence and black frames on ${basename(mediafile)}`, {
		service,
	});
	const ffmpegResult = await ffmpeg(
		[
			'-i',
			mediafile,
			'-af',
			'apad=pad_dur=0.2,silencedetect=n=-55dB:d=0.1',
			'-vf',
			'tpad=stop=1,blackdetect=d=0:pix_th=.01',
			'-f',
			'null',
			'-',
		],
		onProgress
	);
	const blackDetect = ffmpegParseBlackdetect(ffmpegResult.stderr);
	const silenceDetect = ffmpegParseSilencedetect(ffmpegResult.stderr);
	const duration = ffmpegParseDuration(ffmpegResult.stderr);

	const trimResult = calculateTrimParameters(
		duration,
		silenceDetect,
		blackDetect
	);
	logger.info(
		`Detected start: ${trimResult.start}, total media duration: ${trimResult.duration
		} ${!trimResult.isTrimmable ? '(unchanged)' : ''} for file ${basename(
			mediafile
		)}`,
		{ service }
	);
	return trimResult;
}

async function detectFFmpegAacEncoder(mediafile: string) {
	const ffmpeg = getState().binPath.ffmpeg;
	const aacExtractResult = await execa(
		ffmpeg,
		[
			'-t',
			'0',
			'-i',
			mediafile,
			'-hide_banner',
			'-vn',
			'-f',
			'rawvideo',
			'-c',
			'copy',
			'-map',
			'0:a',
			'-',
		],
		{ encoding: 'utf8' }
	);
	return aacExtractResult.stdout?.includes('Lavc');
}

const ffmpegAvifParams = [
	'-c:v', 'libaom-av1',
	'-cpu-used', '8', // Practically same file size, unnoticable quality difference but many times faster compared to default of 1
	'-still-picture', '1',
	'-threads', '2',
	'-crf', '28',
	'-vframes', '1',
	'-r', '25' // Workaround for libaom failing on medias with a huge frame rate fraction (for example 1276051441/42580442). Any value works for extracting a single picture
]

export async function createThumbnail(
	mediafile: string,
	percent: number,
	mediaduration: number,
	mediasize: number,
	uuid: string,
	thumbnailWidth = 600
) {
	const previewfile = resolve(
		resolvedPath('Previews'),
		`${uuid}.${mediasize}.${percent}.avif`
	);
	try {
		const time = Math.floor(mediaduration * (percent / 100));
		await ffmpeg(
			[
				'-ss',
				`${time}`,
				'-y',
				'-i',
				mediafile,
				...ffmpegAvifParams,
				'-filter:v',
				`scale='min(${thumbnailWidth},iw):-1'`,
				previewfile,
			]
		);
	} catch (err) {
		await unlink(previewfile).catch(() => {}); // ffmpeg can leave empty files when it fails
		logger.warn(`Unable to create preview for ${mediafile}`, {
			service,
			obj: err,
		});
	}
}

export async function extractAlbumArt(
	mediafile: string,
	mediasize: number,
	uuid: string,
	thumbnailWidth = 600
) {
	const previewFile = resolve(
		resolvedPath('Previews'),
		`${uuid}.${mediasize}.25.avif`
	);
	try {
		await ffmpeg(
			[
				'-i',
				mediafile,
				'-y',
				...ffmpegAvifParams,
				'-filter:v',
				`scale='min(${thumbnailWidth},iw):-1'`,
				previewFile,
			]
		);
	} catch (err) {
		await unlink(previewFile).catch(() => {}); // ffmpeg can leave empty files when it fails
		if (err?.message?.includes('does not contain any stream')) {
			logger.info(`No cover image found in media file ${mediafile}, skipping`)
			return;
		}
		logger.warn(`Unable to create preview (album art) for ${mediafile}`, {
			service,
			obj: err,
		});
	}
}

export async function mediaHasVideoStream(mediafile: string) {
	const res = await execa(getState().binPath.ffmpeg, ['-hide_banner', '-i', mediafile], {
		reject: false,
		timeout: 3000,
	});
	if (!res.stderr?.includes('Stream #')) return undefined; // Something went wrong if we don't have a "Stream"
	return /Stream #.*: Video: /.test(res.stderr);
}

const avatarCache = new Map<string, number>();

export async function getAvatarResolution(avatar: string): Promise<number> {
	if (avatarCache.has(avatar)) return avatarCache.get(avatar)!;
	try {
		const reso = await execa(getState().binPath.ffmpeg, ['-i', avatar], {
			encoding: 'utf8',
		}).catch(err => err);
		const resoArr = /, ([0-9]+)x([0-9]+)/.exec(reso.stderr);
		const res = +((resoArr || [])[1] || 250);
		avatarCache.set(avatar, res);
		return res;
	} catch (err) {
		logger.warn('Cannot compute avatar resolution', {
			service,
			obj: err,
		});
		return 250;
	}
}

export async function convertAvatar(avatar: string, replace = false) {
	try {
		logger.debug(`Converting avatar ${avatar}`, { service });
		const thumbnailWidth = 256;
		const originalFile = resolve(avatar);
		const optimizedFile = replace
			? resolve(replaceExt(avatar, '.jpg'))
			: resolve(`${avatar}.optimized.jpg`);
		await ffmpeg(
			[
				'-i',
				originalFile,
				'-y',
				'-q:v',
				'8',
				'-filter:v',
				`scale='min(${thumbnailWidth},iw)':-1`,
				'-frames:v',
				'1',
				optimizedFile,
			]
		);
		return optimizedFile;
	} catch (err) {
		logger.warn(`Unable to create optimized version for ${avatar}`, {
			service,
			obj: err,
		});
		throw err;
	}
}

const activeEncodingProcesses = new Array<ResultPromise>();

export async function encodeMedia(
	encodeOptions: FFmpegEncodingOptions,
	onProgress?: (progressInfo: FFmpegProgress) => void
) {
	const ffmpegCapabilities = await getFFmpegCapabilities();
	const encoderMap = getEncoderMap(ffmpegCapabilities);

	if (encoderMap.aac === 'aac' && encodeOptions.audioCodec === 'aac')
		logger.warn(
			'libfdk_aac is not available, using aac for audio encoding. This will result in an often noticeable worse quality',
			{ service }
		);

	encodeOptions.videoCRF =
		encodeOptions.videoCRF ||
		crfStartValueMap[encoderMap[encodeOptions.videoCodec]];

	const ffmpegParams = [
		'-y',

		encodeOptions.trimStartSeconds && '-ss',
		encodeOptions.trimStartSeconds,

		encodeOptions.trimDurationSeconds && '-t',
		encodeOptions.trimDurationSeconds,

		'-i',
		encodeOptions.sourceFile,

		'-movflags', '+faststart', // .mp4 .m4v .m4a .mov
		'-cues_to_front', '1', // .mkv .webm

		'-preset',
		encodeOptions.videoPreset || 'slow',

		// Let ffmpeg decide the audio codec, when set to 'auto'. Null means no audio
		encodeOptions.audioCodec && encodeOptions.audioCodec !== 'auto' && '-c:a',
		encodeOptions.audioCodec &&
		encodeOptions.audioCodec !== 'auto' &&
		(encoderMap[encodeOptions.audioCodec] || encodeOptions.audioCodec),

		encodeOptions.audioCodec && encodeOptions.audioCodec !== 'copy' && '-af',
		encodeOptions.audioCodec && encodeOptions.audioCodec !== 'copy' && 'aformat=channel_layouts=7.1|5.1|stereo',

		encodeOptions.audioCodec === null && '-an',
		...(encodeOptions.audioBitrate
			? ['-b:a', encodeOptions.audioBitrate]
			: audioVbrParamsMap[encoderMap[encodeOptions.audioCodec]] || []),

		// Let ffmpeg decide the video codec, when set to 'auto'. Null means no video
		encodeOptions.videoCodec === null && '-vn',
		encodeOptions.videoCodec && encodeOptions.videoCodec !== 'auto' && '-c:v',
		encodeOptions.videoCodec &&
		encodeOptions.videoCodec !== 'auto' &&
		(encoderMap[encodeOptions.videoCodec] || encodeOptions.videoCodec),
		...((encodeOptions.videoCodec &&
			videoEncoderParamMap[encoderMap[encodeOptions.videoCodec]]) ||
			[]),

		encodeOptions.videoCRF && '-crf',
		encodeOptions.videoCRF,

		encodeOptions.videoColorSpace && '-pix_fmt',
		encodeOptions.videoColorSpace,

		encodeOptions.videoFilter && '-vf',
		encodeOptions.videoFilter,

		encodeOptions.removeEmbeddedSubtitles && '-sn',

		encodeOptions.destFile,
	].filter(param => Boolean(param));

	logger.info(
		`Start encoding of ${encodeOptions.sourceFile} with parameters '${getState().binPath.ffmpeg} ${ffmpegParams.join(' ')}'`,
		{ service }
	);

	await ffmpeg(ffmpegParams, onProgress);

	logger.info(
		`Finished encoding of '${encodeOptions.sourceFile}' to '${encodeOptions.destFile}'`,
		{ service }
	);
	return {
		destFile: encodeOptions.destFile,
		videoCRF: Number(encodeOptions.videoCRF),
		videoEncoder: encoderMap[encodeOptions.videoCodec],
	};
}

export function abortAllMediaEncodingProcesses() {
	try {
		for (const encodingProcess of activeEncodingProcesses) {
			encodingProcess.kill();
			logger.info(`Killed encoding process with pid ${encodingProcess.pid}`, {
				service,
			});
		}
	} catch (err) {
		logger.error(`Failed aborting all encodes : ${err}`, { service, obj: err });
		throw err instanceof ErrorKM ? err : new ErrorKM('ENCODE_MEDIA_ERROR');
	}
}

function calculateTrimParameters(
	mediaDuration: number,
	silencedetect: FFmpegSilencedetectLine[],
	blackdetect?: FFmpegBlackdetectLine[]
) {
	const videoStart =
		blackdetect?.find(bd => bd.black_start < 0.01)?.black_end || 0;
	const audioStart =
		silencedetect.find(sd => sd.silence_start < 0.01)?.silence_end || 0;

	const videoEnd = blackdetect?.[blackdetect.length - 1]?.black_start ?? mediaDuration;
	const audioEnd = silencedetect[silencedetect.length - 1]?.silence_start ?? mediaDuration;

	const mediaStart = Math.min(videoStart, audioStart);
	const mediaEnd = Math.max(videoEnd, audioEnd);
	const trimmedMediaDuration = mediaEnd - mediaStart;

	return {
		start: mediaStart,
		duration: trimmedMediaDuration,
		isTrimmable: trimmedMediaDuration > 0 && (mediaStart > 0 || mediaEnd + 0.1 < mediaDuration),
	};
}

export async function embedCoverImage(mediaFilePath: string, coverFilePath: string, destFolder: string) {
	const currentFileExtension = extname(mediaFilePath).toLowerCase();
	let codec = 'copy';
	let newFileExtension = currentFileExtension;
	// Change container since .aac cover embedding is not supported by ffmpeg
	if (newFileExtension === '.aac')
		newFileExtension = '.m4a';
	if (newFileExtension === '.wav') { // same for .wav
		newFileExtension = '.flac';
		codec = 'flac';
	}

	const outputFile = join(destFolder, randomUUID() + newFileExtension);

	const rawEncoderExtensions = ['.flac', '.opus', '.ogg'];
	const id3v2EncoderExtensions = ['.mp3', '.m4a'];
	try {
		if (rawEncoderExtensions.some(e => newFileExtension.toLowerCase().endsWith(e))) {
			// For opus, flac
			// Extract existing metadata, append the new cover and add metadata back to the audio file
			await embedCoverImageRaw();
		} else if (id3v2EncoderExtensions.some(e => newFileExtension.toLowerCase().endsWith(e))) {
			// For id3v2 (mp3, m4a)
			await embedCoverImageId3v2();
		} else {
			// Fallback
			logger.warn(`No cover image encoder defined for filetype ${newFileExtension.toLowerCase()}`, { service });
			try {
				await embedCoverImageId3v2();
			} catch (err) {
				logger.error(err, { service, obj: err });
				logger.warn(`Failed embedding cover over id3v2, trying raw encoder`, { service, obj: err });
				try {
					await embedCoverImageRaw();
				} catch (err2) {
					logger.error(err2, { service, obj: err2 });
					logger.warn(`Failed embedding cover over raw encoder, aborting`, { service, obj: err });
					throw 'Failed to encode cover image, see logs for details';
				}
			}
		}
	} catch (err: any) {
		logger.error(`Failed embedding cover, aborting`, { service, obj: err });
		throw err;
	}

	return outputFile;

	async function embedCoverImageId3v2() {
		logger.info(`Embedding cover image over id3v2 to file ${outputFile}`, { service, obj: {mediaFilePath, coverFilePath, outputFile} });
		await ffmpeg([
			'-i',
			mediaFilePath,
			'-i',
			coverFilePath,
			'-y',
			'-c',
			'copy',
			'-map',
			'0:a',
			'-map',
			'1:v',
			'-id3v2_version',
			'3',
			'-disposition:v',
			'attached_pic',
			'-metadata:s:v',
			'title="Album cover"',
			'-metadata:s:v',
			'comment="Cover (front)"',
			outputFile,
		]);
	}

	async function embedCoverImageRaw() {
		logger.info(`Embedding cover image over raw encoder to file ${outputFile}`, { service, obj: {mediaFilePath, coverFilePath, outputFile} });
		const picture = await readFile(coverFilePath);
		const ffmetadataFilePath = outputFile + '.FFMETADATA';
		await ffmpeg([
			'-i',
			mediaFilePath,
			'-y',
			'-f',
			'ffmetadata',
			ffmetadataFilePath
		]);
		const metadata = encodeCoverImage(picture);
		await appendFile(ffmetadataFilePath, `\nMETADATA_BLOCK_PICTURE=${metadata}\n`, 'utf-8');
		await ffmpeg([
			'-i',
			mediaFilePath,
			'-i',
			ffmetadataFilePath,
			'-y',
			'-c',
			codec,
			'-map',
			'0:a',
			'-map_metadata',
			'1',
			outputFile,
		]);
		await unlink(ffmetadataFilePath);
	}
}
