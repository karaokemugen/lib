import { DBPL } from '../../types/database/playlist.js';
import { plOrderParam } from '../utils/constants.ts';
import { DBPLBase, DBPLCBase } from './database/playlist.js';
import { KaraParams } from './kara.js';

export type PLOrderParam = typeof plOrderParam[number];

export interface PLParams {
	username?: string;
	plaid?: string;
	slug?: string;
	containsKID?: string;
	includeUserAsContributor?: boolean;
	byUsername?: string;
	filter?: string;
	order?: PLOrderParam;
	reverseOrder?: boolean;
	favorites?: string;
}

export interface ServerDBPL extends DBPLBase {
	favorited?: number;
	flag_favorites?: boolean;
}

export interface PLCParams extends KaraParams {
	plaid: string;
	orderByLikes?: boolean;
	incomingSongs?: boolean;
	filterByUser?: string;
}

export interface PLCEditParams {
	flag_free?: boolean;
	flag_visible?: boolean;
	flag_accepted?: boolean;
	flag_refused?: boolean;
	flag_playing?: boolean;
	flat_online?: boolean;
	flag_visible_online?: boolean;
	type_smart?: boolean;
	pos?: number;
	criterias?: Criteria[];
	username?: string;
	nickname?: string;
}

export interface PLCSearchParams {
	filter?: string;
	from?: number;
	size?: number;
	random?: number;
	orderByLikes?: boolean;
	incomingSongs?: boolean;
	filterByUser?: string;
}

export interface PlaylistExport {
	Header?: {
		version: number;
		description: string;
	};
	PlaylistInformation?: DBPL;
	PlaylistContents?: DBPLCBase[];
	PlaylistCriterias?: Criteria[];
	PlaylistContributors?: string[];
	Server?: string;
}

export interface Criteria {
	type: number;
	value: any;
	plaid?: string;
	value_i18n?: string;
}

export interface UnaggregatedCriteria {
	kid: string;
	criterias: Criteria[];
	duration?: number;
	created_at?: Date;
}
export interface AggregatedCriteria {
	kid: string;
	criterias: Criteria[];
}
