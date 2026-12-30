/**
 * Tools used to manipulate .kara files : reading, extracting info, etc.
 */

import { randomUUID, UUID } from 'crypto';
import { promises as fs, Stats } from 'fs';
import { ensureDir } from 'fs-extra';
import { cloneDeep } from 'lodash';
import { basename, dirname, extname, resolve } from 'path';
import { v4 as UUIDv4 } from 'uuid';
import z from 'zod';

import { getState } from '../../utils/state.js';
import { determineRepo, getRepoManifest } from '../services/repo.js';
import { DownloadedStatus } from '../types/database/download.js';
import { DBKara, DBKaraTag } from '../types/database/kara.js';
import { KaraFileV4, MediaInfo } from '../types/kara.js';
import { resolvedPath, resolvedPathRepos } from '../utils/config.js';
import {
	loudnormRegexp,
	mediaFileRegexp,
	tagTypes,
	tagTypesKaraFileV4Order,
} from '../utils/constants.js';
import { ErrorKM } from '../utils/error.js';
import { extractSubtitles, getMediaInfo } from '../utils/ffmpeg.js';
import { fileExists, resolveFileInDirs } from '../utils/files.js';
import logger from '../utils/logger.js';
import { validateMediaInfoByRules } from '../utils/mediaInfoValidation.js';
import { clearEmpties, removeNulls, sortJSON } from '../utils/objectHelpers.js';
import { check } from '../utils/validators.js';

const service = 'KaraFile';

export async function getDataFromKaraFile(
	karaFile: string,
	silent = { media: false, lyrics: false },
	isValidate = false
): Promise<KaraFileV4> {
	const state = getState();
	let error = false;
	let isKaraModified = false;
	let mediaFile: string = '';
	let downloadStatus: DownloadedStatus;
	let kara: KaraFileV4;
	let rawData: string;
	try {
		rawData = await fs.readFile(karaFile, 'utf-8');
	} catch (err) {
		throw `Kara file ${karaFile} is not readable : ${err}`;
	}
	try {
		kara = JSON.parse(rawData);
	} catch (err) {
		throw `Kara file ${karaFile} is not valid JSON`;
	}
	verifyKaraData(kara);

	const media = kara.medias[0];
	const lyricsInfos = kara.medias[0].lyrics ?? [];
	kara.data.repository = determineRepo(karaFile);

	try {
		const mediaFiles = await resolveFileInDirs(
			media.filename,
			resolvedPathRepos('Medias', kara.data.repository)
		);
		mediaFile = mediaFiles[0];
		downloadStatus = 'DOWNLOADED';
	} catch (err) {
		if (!silent.media)
			logger.debug(`Media file not found: ${media.filename}`, { service });
		if (state.opt.strict && !state.opt.noMedia) {
			strictModeError(
				`Media file ${media.filename} is missing (double check that the repository is correct in the kara.json file and that the media file actually exists)`
				, kara.data.songname);
			error = true;
		}
		downloadStatus = 'MISSING';
	}
	for (const lyricsInfo of lyricsInfos) {
		let lyricsFile = '';
		try {
			if (lyricsInfo.filename) {
				lyricsFile = lyricsInfo.filename;
				await resolveFileInDirs(
					lyricsInfo.filename,
					resolvedPathRepos('Lyrics', kara.data.repository)
				);
			}
		} catch (err) {
			if (!silent.lyrics)
				logger.debug(`Lyrics file not found: ${lyricsFile}`, { service });
			if (state.opt.strict) {
				strictModeError(
					'Lyrics file is missing (double check that the repository is correct in the kara.json file and that the lyrics file actually exists)'
					, kara.data.songname);
				error = true;
			}
		}
	}

	if (mediaFile && (state.opt.strict || isValidate) && !state.opt.noMedia) {
		const mediaInfo = await extractMediaTechInfos(mediaFile, media.filesize);
		if (mediaInfo.error) {
			if (mediaInfo.size !== null && state.opt.strict && !state.opt.noMedia) {
				strictModeError(
					`Media data is wrong for: ${mediaFile}. Make sure you have uploaded the right file or that you have regenerated the kara.json file. Actual media file size : ${mediaInfo.size} - Media file size in kara.json : ${media.filesize}`
					, kara.data.songname);
				error = true;
			}
			if (mediaInfo.size === null && state.opt.strict) {
				strictModeError(
					`Media file could not be read by ffmpeg: ${mediaFile}`
					, kara.data.songname);
				error = true;
			}
		} else if (mediaInfo.size) {
			if (state.opt.strict) {
				strictModeError(
					`Media data is wrong for: ${mediaFile}. Make sure you have uploaded the right file or that you have regenerated the kara.json file. Actual media file size : ${mediaInfo.size} - Media file size in kara.json : ${media.filesize}`
					, kara.data.songname);
				error = true;
			}
			isKaraModified = true;
			kara.medias[0].filesize = mediaInfo.size;
			kara.medias[0].duration = mediaInfo.duration;
			kara.medias[0].loudnorm = mediaInfo.loudnorm;
		}
	}
	// Who really adds songs that long? REALLY?
	if (+kara.medias[0].duration > 32767) { 
		if (state.opt.strict) {
			strictModeError(
				`Media data is wrong for: ${mediaFile}. Duration is too long! It exceeds 32767 seconds at ${kara.medias[0].duration}`
				, kara.data.songname);
			error = true;
		}
		// Let's be nice for a second.
		kara.medias[0].duration = 32767;
		isKaraModified = true;

	}
	// Control if a tag is present twice in the same type
	for (const type of Object.keys(tagTypes)) {
		const karaTypeTags = kara.data.tags && type in kara.data.tags && kara.data.tags[type]
		if (Array.isArray(karaTypeTags) && karaTypeTags.length > 0) {
			const tags = new Set();
			for (const tag of karaTypeTags) {
				if (tags.has(tag)) {
					// This IS fatal. For now let's keep it to strict mode.
					if (state.opt.strict) {
						strictModeError(
							`Song has the same tag twice in type ${type} : ${tag}`
							, kara.data.songname);
						error = true;
					}
				}
				tags.add(tag);
			}
		}
	}
	return {
		...kara,
		meta: {
			karaFile: basename(karaFile),
			error,
			isKaraModified,
			downloadStatus
		}
	};
}

export async function extractMediaTechInfos(
	mediaFile: string,
	size?: number,
	computeLoudnorm = true
): Promise<MediaInfo> {
	// noInfo is when everything about the file is fine, sizes are the same, no need to fetch media info from ffmpeg.
	// errorInfo is when there's been an error (file not found, ffmpeg failed, etc.)
	const noInfo = {
		error: false,
		loudnorm: '',
		duration: NaN,
		filename: basename(mediaFile),
	};
	const errorInfo = {
		error: true,
		loudnorm: '',
		duration: NaN,
		filename: basename(mediaFile),
	};
	if (!getState().opt.noMedia) {
		let mediaStats: Stats;
		try {
			mediaStats = await fs.stat(mediaFile);
		} catch (err) {
			// Return early if file isn't found
			return errorInfo;
		}
		if (mediaStats.size !== size) {
			const mediaData = await getMediaInfo(mediaFile, computeLoudnorm);
			if (mediaData.error) return errorInfo;
			return {
				error: false,
				size: mediaStats.size,
				duration: mediaData.duration,
				loudnorm: mediaData.loudnorm,
				filename: basename(mediaFile),
				fileExtension: extname(mediaFile).replace('.', ''),

				mediaType: mediaData.mediaType,
				overallBitrate: mediaStats.size / mediaData.duration,

				hasVideoStream: mediaData.hasVideoStream,
				videoCodec: mediaData.videoCodec,
				videoResolution: mediaData.videoResolution,
				videoColorspace: mediaData.videoColorspace,
				videoIsHdr: mediaData.videoIsHdr,
				videoHdrTransfer: mediaData.videoHdrTransfer,
				videoAspectRatio: mediaData.videoAspectRatio,
				videoFramerate: mediaData.videoFramerate,
				videoOffset: mediaData.videoOffset,

				hasAudioStream: mediaData.hasAudioStream,
				audioCodec: mediaData.audioCodec,
				audioSampleRate: mediaData.audioSampleRate,
				audioChannelLayout: mediaData.audioChannelLayout,
				audioOffset: mediaData.audioOffset,
				hasCoverArt: mediaData.mediaType === 'audio' && !!mediaData.videoResolution,

				hasEmbeddedSubtitles: mediaData.hasEmbeddedSubtitles,
				hasAttachments: mediaData.hasAttachments,

				warnings: mediaData.warnings
			};
		}
		return noInfo;
	}
	return noInfo;
}

export async function getMediaFileInfo(mediaFile: string, repo: string) {
	const mediaFilePath = await resolveFileInDirs(
		mediaFile,
		resolvedPathRepos('Medias', repo)
	);
	if (await fileExists(mediaFilePath[0]))
		return extractMediaTechInfos(mediaFilePath[0], undefined, false);
	throw 'Mediafile not found';
}

export async function validateMediaInfo(mediaInfo: MediaInfo, repo: string) {
	const manifest = getRepoManifest(repo);
	if (!manifest) throw new ErrorKM('UNKNOWN_REPOSITORY', 404, false);
	try {
		return validateMediaInfoByRules(mediaInfo, manifest);
	} catch (err) {
		logger.error(err, { service });
		throw new ErrorKM('MEDIA_VALIDATION_ERROR', 406, false);
	}
}

export async function writeKara(karafile: string, karaData: KaraFileV4) {
	const date = new Date();
	karaData.data.modified_at = date.toISOString();
	const dataToWrite = cloneDeep(karaData);
	delete dataToWrite.meta;
	clearEmpties(dataToWrite);
	if (dataToWrite.medias[0] && !dataToWrite.medias[0].lyrics) {
		dataToWrite.medias[0].lyrics = [];
	}
	dataToWrite.data = sortJSON(dataToWrite.data);
	dataToWrite.medias[0] = sortJSON(dataToWrite.medias[0]);
	if (dataToWrite.medias[0].lyrics[0]) dataToWrite.medias[0].lyrics[0] = sortJSON(dataToWrite.medias[0].lyrics[0]);
	const dir = dirname(karafile);
	await ensureDir(dir);
	await fs.writeFile(karafile, JSON.stringify(dataToWrite, null, 2));
}

export async function extractVideoSubtitles(
	videoFile: string,
	kid: UUID | string = UUIDv4()
): Promise<string> {
	// FIXME: For now we only support extracting ASS from a container.
	// If a MKV or MP4 contains SRT or LRC streams, we have no way to know about them yet.
	// Deal with it for now.
	// We'd need to first scan the file with ffmpeg to identify subtitle streams and then extract the first one depending on what it reports to be.
	const extractFile = resolve(resolvedPath('Temp'), `kara_extract.${kid}.ass`);
	await extractSubtitles(videoFile, extractFile);
	// We'll remove subtitles there. If the previous function returned something, then it means we have to remove them.
	logger.info(`Subtitles extracted from ${videoFile} to ${extractFile}`, { service })
	return extractFile;
}

/**
 * Generate info to write in a .kara.json file from an object passed as argument by filtering out unnecessary fields and adding default values if needed.
 */
export function formatKaraV4(kara: DBKara): KaraFileV4 {
	// Until we manage media version in the kara form, use this.
	const mediaVersionArr = kara.titles[kara.titles_default_language || 'eng'].split(' ~ ');
	const mediaVersion =
		mediaVersionArr.length > 1
			? mediaVersionArr[mediaVersionArr.length - 1].replace(' Vers', '')
			: 'Default';
	const tags = {};
	for (const tagType of Object.keys(tagTypesKaraFileV4Order)) {
		if (kara[tagType] && kara[tagType].length > 0) {
			tags[tagType] = kara[tagType].map((t: DBKaraTag) => t.tid);
		}
	}
	const json: KaraFileV4 = {
		header: {
			version: 4,
			description: 'Karaoke Mugen Karaoke Data File',
		},
		medias: [
			{
				default: true,
				duration: kara.duration || 0,
				filename: kara.mediafile,
				filesize: kara.mediasize || 0,
				loudnorm: kara.loudnorm || '',
				lyrics: kara.lyrics_infos,
				version: mediaVersion,
			},
		],
		data: {
			comment: kara.comment || undefined,
			created_at:
				typeof kara.created_at === 'object'
					? kara.created_at.toISOString()
					: kara.created_at,
			from_display_type: kara.from_display_type,
			ignoreHooks: kara.ignore_hooks || false,
			kid: kara.kid || randomUUID(),
			modified_at:
				typeof kara.modified_at === 'object'
					? kara.modified_at.toISOString()
					: kara.modified_at,
			parents: kara.parents?.length > 0 ? removeNulls(kara.parents.sort()) : undefined,
			repository: kara.repository,
			songname: kara.songname || undefined,
			songorder: kara.songorder ? +kara.songorder : undefined,
			tags,
			titles: kara.titles,
			titles_default_language: kara.titles_default_language,
			titles_aliases:
				kara.titles_aliases?.length > 0 ? removeNulls(kara.titles_aliases) : undefined,
			year: +kara.year,
		},
		meta: {}
	};
	json.data = sortJSON(json.data);
	json.medias[0] = sortJSON(json.medias[0]);
	if (json.medias[0].lyrics[0]) {
		json.medias[0].lyrics[0] = sortJSON(json.medias[0].lyrics[0]);
	}
	return json;
}

export function karaDataValidationErrors(karaData: KaraFileV4) {
	check(karaData, karaConstraintsV4);
}

export function verifyKaraData(karaData: KaraFileV4) {
	try {
		karaDataValidationErrors(karaData);
	} catch (err) {
		logger.error(`Invalid karaoke data: ${JSON.stringify(err)}`);
		throw err
	}
}

export async function getLyrics(sub: string, repo: string): Promise<string> {
	const subfile = await resolveFileInDirs(
		sub,
		resolvedPathRepos('Lyrics', repo)
	);
	if (await fileExists(subfile[0])) return fs.readFile(subfile[0], 'utf-8');
	throw 'Subfile not found';
}

function strictModeError(data: string, songname: string) {
	logger.error(
		`STRICT MODE ERROR (${songname}) : ${data}`,
		{ service }
	);
}

export function trimKaraData(kara: KaraFileV4): KaraFileV4 {
	for (const lang of Object.keys(kara.data.titles)) {
		kara.data.titles[lang] = kara.data.titles[lang]
			.trim()
			.replaceAll('\\t', '')
			.replaceAll('\\n', '')
			.replaceAll('\\r', '');
	}
	if (kara.data.titles_aliases)
		kara.data.titles_aliases.forEach((_, i) => {
			kara.data.titles_aliases[i] = kara.data.titles_aliases[i]
				.trim()
				.replaceAll('\\t', '')
				.replaceAll('\\n', '')
				.replaceAll('\\r', '');
		});
	return kara;
}

export const lyricsConstraints = z.object({
	filename: z.string().min(1).optional(),
	version: z.string().min(1).optional(),
	default: z.coerce.boolean().optional(),
});

export const mediaConstraints = z.object({
	filename: z.string().min(1).regex(mediaFileRegexp, {
		message: 'is invalid (format)',
	}),
	filesize: z.coerce.number().int().min(0),
	loudnorm: z.string().regex(loudnormRegexp).or(z.literal('')).optional(),
	duration: z.coerce.number().int().min(0),
	version: z.string().min(1).optional(),
	default: z.coerce.boolean().optional(),
	lyrics: z.array(lyricsConstraints).optional(),
});

export const karaConstraintsV4 = z
	.object({
		header: z.object({
			version: z.coerce.number().int().gte(4),
			description: z.literal('Karaoke Mugen Karaoke Data File'),
		}),
		medias: z.array(mediaConstraints),
		data: z
			.object({
				titles: z.record(z.string(), z.string()),
				tags: z
					.object({
						songtypes: z.array(z.uuidv4()).optional(),
						singergroups: z.array(z.uuidv4()).optional(),
						singers: z.array(z.uuidv4()).optional(),
						songwriters: z.array(z.uuidv4()).optional(),
						creators: z.array(z.uuidv4()).optional(),
						authors: z.array(z.uuidv4()).optional(),
						misc: z.array(z.uuidv4()).optional(),
						langs: z.array(z.uuidv4()).optional(),
						platforms: z.array(z.uuidv4()).optional(),
						origins: z.array(z.uuidv4()).optional(),
						genres: z.array(z.uuidv4()).optional(),
						families: z.array(z.uuidv4()).optional(),
						groups: z.array(z.uuidv4()).optional(),
						versions: z.array(z.uuidv4()).optional(),
						warnings: z.array(z.uuidv4()).optional(),
						franchises: z.array(z.uuidv4()).optional(),
					})
					.loose()
					.optional(),
				songorder: z.coerce.number().int().nullish(),
				year: z.coerce.number().int().min(0).max(10000).optional(),
				kid: z.uuidv4(),
				created_at: z.iso.datetime({offset: true}),
				modified_at: z.iso.datetime({offset: true}),
				ignoreHooks: z.boolean().optional(),
			})
			.loose(),
	})
	.loose();