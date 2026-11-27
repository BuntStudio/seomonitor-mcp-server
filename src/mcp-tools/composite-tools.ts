import { SEOMonitorClient } from '../clients/seomonitor-client.js';

/**
 * Composite Tools
 * Answer-shaped tools that aggregate or post-process multiple rank-tracker
 * endpoints so one business question maps to one tool call: exact filtered
 * keyword counts, deterministic top-N, one-call campaign overview widgets,
 * per-engine AI Search comparison, and cited landing-page rollups.
 *
 * Ported from the AI Copilot MCP (ai-copilot backend/src/mcp/tools.ts).
 */

const MAX_RESULT_LENGTH = 8000;

const INTENT_VALUES = ['informational', 'commercial', 'transactional', 'navigational'] as const;
const DEVICE_VALUES = ['desktop', 'mobile'] as const;
const TOP_KEYWORD_METRICS = ['volume', 'rank', 'opportunity', 'yoy', 'rank_trend'] as const;
const DIRECTIONS = ['top', 'bottom'] as const;
const AI_SEARCH_ENGINES = ['openai', 'gemini', 'perplexity', 'claude'] as const;
const FIND_ORDER_FIELDS = ['search_volume', 'rank', 'opportunity', 'keyword'] as const;

function defaultDateRange(): { startDate: string; endDate: string } {
  const end = new Date();
  const start = new Date();
  start.setDate(end.getDate() - 30);
  return {
    startDate: start.toISOString().split('T')[0],
    endDate: end.toISOString().split('T')[0],
  };
}

function dateArgs(args: any): { startDate: string; endDate: string } {
  const defaults = defaultDateRange();
  return {
    startDate: args.start_date || defaults.startDate,
    endDate: args.end_date || defaults.endDate,
  };
}

function clampedNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function asBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function compactJson(data: unknown): string {
  let json = JSON.stringify(data, null, 2);
  if (json.length > MAX_RESULT_LENGTH) json = JSON.stringify(data);
  if (json.length > MAX_RESULT_LENGTH) {
    json = `${json.substring(0, MAX_RESULT_LENGTH)}\n... [TRUNCATED]`;
  }
  return json;
}

function textResult(data: unknown) {
  return { content: [{ type: 'text', text: compactJson(data) }] };
}

// compactJson truncates mid-string, which turns an oversized page into invalid
// JSON. For a paged result that is worse than a short page: the caller can't
// read `returned` and its offset arithmetic silently breaks. Drop rows until
// the payload fits and let the caller page again. Tools whose rows are chunky
// enough that the default budget caps pages far below their documented limit
// (positioning: ~600 bytes/row -> 12 rows of a promised 100) pass a larger
// budget; emission stays here because textResult would re-truncate at the
// default budget.
function fitPagedResult(build: (rows: any[]) => any, rows: any[], budget = MAX_RESULT_LENGTH) {
  let page = rows;
  let payload = build(page);
  while (page.length > 1 && JSON.stringify(payload).length > budget) {
    page = page.slice(0, Math.max(1, Math.floor(page.length * 0.8)));
    payload = build(page);
  }
  let json = JSON.stringify(payload, null, 2);
  if (json.length > budget) json = JSON.stringify(payload);
  return { content: [{ type: 'text', text: json }] };
}

function normalizeHost(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return value.replace(/^https?:\/\//, '').split('/')[0].replace(/^www\./, '').toLowerCase() || null;
  }
}

function hostMatches(url: string, host: string | null): boolean {
  if (!host) return true;
  const candidate = normalizeHost(url);
  return !!candidate && (candidate === host || candidate.endsWith(`.${host}`));
}

function hasSerpFeature(keyword: any, device: string, feature: string): boolean {
  const feats = keyword?.serp_data?.[device];
  return Array.isArray(feats) && feats.some((f: any) => String(f?.feature).toUpperCase() === feature.toUpperCase());
}

function hasAioPresence(keyword: any, device: string): boolean {
  return hasSerpFeature(keyword, device, 'AIO')
    || keyword?.ai_overview?.[device]?.any_brand_present === true
    || keyword?.ai_overview?.[device]?.my_brand_present === true;
}

// /keywords returns opportunity as { score, difficulty, ... } where score is a
// numeric string ("8"), 0, or "N/A" when no score exists; null means no score.
function opportunityScore(keyword: any): number | null {
  const score = keyword?.opportunity?.score;
  if (score == null || score === '' || score === 'N/A') return null;
  const n = Number(score);
  return Number.isFinite(n) ? n : null;
}

function keywordBrandFlag(keyword: any): boolean | undefined {
  if (typeof keyword?.brand === 'boolean') return keyword.brand;
  if (typeof keyword?.is_brand === 'boolean') return keyword.is_brand;
  if (typeof keyword?.is_brand_keyword === 'boolean') return keyword.is_brand_keyword;
  const labels = String(keyword?.labels ?? '').toLowerCase().split(',').map((x) => x.trim());
  if (labels.some((label) => label === 'brand' || label === 'brands' || label === 'branded')) return true;
  return undefined;
}

function rankBandMatches(rank: unknown, capRank: number, band: string | undefined): boolean {
  if (!band) return true;
  const normalized = band.toLowerCase().replace(/[\s-]+/g, '_');
  const r = typeof rank === 'number' ? rank : Number(rank);
  const finiteRank = Number.isFinite(r) ? r : null;
  const ranking = finiteRank != null && finiteRank < capRank;
  if (normalized === 'top_3') return ranking && finiteRank! <= 3;
  if (normalized === 'top_10') return ranking && finiteRank! <= 10;
  if (normalized === 'top_20') return ranking && finiteRank! <= 20;
  if (['outside_top_20', 'beyond_top_20', 'ranked_outside_top_20', 'not_top_20'].includes(normalized)) {
    return finiteRank != null && finiteRank > 20;
  }
  if (['not_ranking', 'non_ranking', 'unranked'].includes(normalized)) return !ranking;
  if (['ranking', 'ranked'].includes(normalized)) return ranking;
  return true;
}

function collectCitationUrls(value: any, keyHint = ''): string[] {
  if (!value) return [];
  if (Array.isArray(value)) {
    if (['links', 'citations', 'citation_urls', 'urls'].includes(keyHint)) {
      return value.flatMap((item) => {
        if (typeof item === 'string') return [item];
        if (item && typeof item === 'object') {
          return [item.url, item.href, item.link, item.citation_url].filter((url): url is string => typeof url === 'string');
        }
        return [];
      });
    }
    return value.flatMap((item) => collectCitationUrls(item));
  }
  if (typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) => collectCitationUrls(child, key));
  }
  return [];
}

function keywordFilterOptions(args: any) {
  return {
    intent: args.intent as string | undefined,
    serpFeature: args.serp_feature as string | undefined,
    rankBand: args.rank_band as string | undefined,
    brand: asBoolean(args.brand),
    aioPresence: asBoolean(args.aio_presence),
    aisPresence: asBoolean(args.ais_presence),
  };
}

function segmentOptions(args: any) {
  return {
    intent: args.intent as string | undefined,
    hasAio: asBoolean(args.has_aio),
    brand: asBoolean(args.brand),
    nonBrand: asBoolean(args.non_brand),
    top10: asBoolean(args.top_10),
  };
}

const KEYWORD_FILTER_SCHEMA = {
  intent: { type: 'string', enum: [...INTENT_VALUES], description: 'Optional: Filter by search intent' },
  serp_feature: { type: 'string', description: 'Optional: Filter by SERP feature code present on the keyword SERP, e.g. AIO, PLC/Local Pack, TOP/Top Stories, PAA, IMG, VID' },
  rank_band: { type: 'string', description: 'Optional: Google rank band filter, e.g. top_3, top_10, top_20, outside_top_20, not_ranking' },
  brand: { type: 'boolean', description: 'Optional: Filter brand-only keywords when true, non-brand keywords when false' },
  aio_presence: { type: 'boolean', description: 'Optional: Filter keywords where Google AI Overview is present on the SERP (SERP presence, not necessarily your brand citation)' },
  ais_presence: { type: 'boolean', description: 'Optional: Filter keywords with AI Search presence/citations across ChatGPT, Gemini, Perplexity, or Claude' },
};

const SEGMENT_FILTER_SCHEMA = {
  intent: { type: 'string', enum: [...INTENT_VALUES], description: 'Optional: Strategy segment filter by intent, e.g. commercial' },
  has_aio: { type: 'boolean', description: 'Optional: Strategy segment filter: only keywords whose SERP has AI Overview' },
  brand: { type: 'boolean', description: 'Optional: Strategy segment filter: brand-only keywords' },
  non_brand: { type: 'boolean', description: 'Optional: Strategy segment filter: non-brand keywords' },
  top_10: { type: 'boolean', description: 'Optional: Strategy segment filter: keywords ranking in Google top 10' },
};

const DATE_RANGE_SCHEMA = {
  start_date: { type: 'string', description: 'Optional: Start date (YYYY-MM-DD). Defaults to 30 days ago' },
  end_date: { type: 'string', description: 'Optional: End date (YYYY-MM-DD). Defaults to today' },
};

// Paginate /keywords until the full tracked set (capped at 5000 rows) is in
// memory, so downstream filters/counts are exact instead of page-local.
async function fetchAllKeywords(
  seoClient: SEOMonitorClient,
  campaignId: number,
  args: any,
): Promise<{ rows: any[]; complete: boolean }> {
  const { startDate, endDate } = dateArgs(args);
  const pageSize = 1000;
  const maxRows = 5000;
  const rows: any[] = [];
  let offset = 0;
  let complete = true;

  for (;;) {
    const page = await seoClient.getKeywordData(campaignId, {
      startDate,
      endDate,
      groupId: args.group_id,
      device: args.device,
      ...keywordFilterOptions(args),
      limit: pageSize,
      offset,
    });
    const pageRows = Array.isArray(page) ? page : [];
    rows.push(...pageRows);
    if (pageRows.length < pageSize) break;

    offset += pageSize;
    if (rows.length >= maxRows) {
      complete = false;
      break;
    }
  }

  return { rows, complete };
}

// Wrap a widget sub-request so one failing endpoint degrades that widget
// instead of failing the whole overview call.
function safe(label: string, p: Promise<any>): Promise<{ label: string; value?: any; error?: string; status?: number }> {
  return p
    .then((value) => ({ label, value }))
    .catch((e: any) => ({ label, error: String(e?.response?.status || e?.message || 'failed'), status: e?.response?.status }));
}

export class CompositeTools {
  static getTopKeywordsDefinition() {
    return {
      name: 'seomonitor_get_top_keywords',
      title: 'Get Top Keywords',
      annotations: { title: 'Get Top Keywords', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Get deterministic top or bottom N keywords ranked server-side across all tracked keywords. Use this for top/bottom/best/worst/highest/lowest keyword questions.',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: { type: 'integer', description: 'Required campaign ID' },
          metric: { type: 'string', enum: [...TOP_KEYWORD_METRICS], description: 'Required: Metric to rank by: volume, rank, opportunity, yoy, or rank_trend. rank_trend orders like the app Trend column: by visibility impact of the rank change (close variations count as 0 impact), ties broken by rank change' },
          device: { type: 'string', enum: ['desktop', 'mobile'], description: 'Optional: Device whose ranks drive rank, rank_trend and opportunity ordering. Default desktop' },
          n: { type: 'integer', description: 'Optional: How many keywords to return. Default 10, max 50' },
          direction: { type: 'string', enum: [...DIRECTIONS], description: 'Optional: "top" means best, "bottom" means worst. Default top' },
          group_id: { type: 'string', description: 'Optional: Keyword group ID' },
          search: { type: 'string', description: 'Optional: Filter keywords by search term' },
          ...DATE_RANGE_SCHEMA,
        },
        required: ['campaign_id', 'metric'],
      },
    };
  }

  static getFindKeywordsDefinition() {
    return {
      name: 'seomonitor_find_keywords',
      title: 'Find Keywords',
      annotations: { title: 'Find Keywords', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Filter keywords across the entire tracked set and return an exact count plus matched rows. Suited to "how many keywords..." and whole-campaign filtered questions where paged results from seomonitor_get_keyword_data would give "first page only" answers. The scanned set includes close variations (rows with main_keyword_id set), which the app\'s Strategy-page cards do NOT count — only_main_keywords:true matches the app\'s count; an unfiltered count reads higher (e.g. 330 vs the card\'s 285). Rows come back in a stable order and limit/offset page through the matched set, so advancing offset by "returned" while has_more is true reaches further rows without repeats. "returned" can be below the requested limit when a full page would not fit the response budget.',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: { type: 'integer', description: 'Required campaign ID' },
          intent: { type: 'string', enum: [...INTENT_VALUES], description: 'Optional: Search intent filter' },
          rank_max: { type: 'number', description: 'Optional: Keep keywords ranking at or better than this position, e.g. 10 for top 10' },
          rank_min: { type: 'number', description: 'Optional: Keep keywords ranking at or worse than this position' },
          not_ranking: { type: 'boolean', description: 'Optional: true means only keywords not ranking at the tracked depth' },
          volume_min: { type: 'number', description: 'Optional: Minimum search volume' },
          volume_max: { type: 'number', description: 'Optional: Maximum search volume' },
          opportunity_min: { type: 'number', description: 'Optional: Minimum opportunity score (0-10, for the requested device). Keywords without a score (N/A) are excluded' },
          serp_feature: { type: 'string', description: 'Optional: SERP feature code, e.g. AIO, PAA, IMG, VID, ADT' },
          rank_band: { type: 'string', description: 'Optional: Rank band, e.g. top_3, top_10, top_20, outside_top_20, not_ranking' },
          brand: { type: 'boolean', description: 'Optional: Filter brand-only keywords when true, non-brand keywords when false' },
          aio_presence: { type: 'boolean', description: 'Optional: Filter by Google AI Overview SERP presence. Different from in_aio, which is brand presence in the AI Overview' },
          ais_presence: { type: 'boolean', description: 'Optional: Filter by AI Search presence/citations across ChatGPT/Gemini/Perplexity/Claude' },
          in_aio: { type: 'boolean', description: 'Optional: Keep keywords where ANY brand is named in the AI Overview — not necessarily this campaign\'s brand. Use my_brand_in_aio for the campaign\'s own brand. Like every AIO/AIS filter here it reads the state as of the window\'s end date, not per-date history, so the matched count does not change with the range; for per-date AIO history use seomonitor_get_daily_keyword_ranks_ai_overview' },
          in_ai_search: { type: 'boolean', description: 'Optional: Keep keywords where ANY brand is named in the AI Search answer (ChatGPT/Perplexity/Gemini/Claude) — not necessarily this campaign\'s brand. Use my_brand_in_ai_search for the campaign\'s own brand' },
          my_brand_in_aio: { type: 'boolean', description: 'Optional: Keep keywords where this campaign\'s brand is named in the AI Overview (on the requested device). Same end-date state as in_aio' },
          my_brand_in_ai_search: { type: 'boolean', description: 'Optional: Keep keywords where this campaign\'s brand is named in the AI Search answer. Same end-date state as in_ai_search' },
          only_main_keywords: { type: 'boolean', description: 'Optional: true drops close variations (rows whose main_keyword_id is set) so counts match the app, whose Strategy-page cards count main keywords only. Default false — the full listing includes close variations, so an unfiltered count reads higher than the app card' },
          group_id: { type: 'string', description: 'Optional: Keyword group ID' },
          device: { type: 'string', enum: [...DEVICE_VALUES], description: 'Optional: Device for rank/SERP/AIO filters. Default desktop. The campaign may track this device to a shallower depth than the other — check primary_device and max_tracked_position_desktop/mobile from seomonitor_get_tracked_campaigns before reading a device comparison' },
          limit: { type: 'integer', description: 'Optional: Max matched rows to return per page. Default 50, max 100' },
          offset: { type: 'integer', description: 'Optional: Row offset into the matched set. Default 0. Rows come back in a stable order, so advancing offset by "returned" never repeats or skips a keyword. Each call re-scans the campaign, so it suits reaching a specific slice or walking a modest set; group_id and filters narrow a long listing' },
          order_by: { type: 'string', enum: [...FIND_ORDER_FIELDS], description: 'Optional: Sort the matched set before paging. Default is by keyword_id (stable, arbitrary)' },
          order_direction: { type: 'string', enum: ['asc', 'desc'], description: 'Optional: Sort direction for order_by. Default desc. Keywords with no value sort last either way' },
          ...DATE_RANGE_SCHEMA,
        },
        required: ['campaign_id'],
      },
    };
  }

  static getTopAiSearchKeywordsDefinition() {
    return {
      name: 'seomonitor_get_top_ai_search_keywords',
      title: 'Get Top AI Search Keywords',
      annotations: { title: 'Get Top AI Search Keywords', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Top keywords where a brand is present in AI Search across ChatGPT/Perplexity/Gemini/Claude. Scans the full tracked set and sorts by search volume. only_my_brand:false covers any-brand presence, competitor/source gaps, and "other brands present but not us" discovery. Each row includes keyword_id, which seomonitor_get_keyword_ai_search_data and seomonitor_get_top_cited_landing_pages accept for follow-up evidence.',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: { type: 'integer', description: 'Required campaign ID' },
          only_my_brand: { type: 'boolean', description: 'Optional: true means only your brand presence. false means any brand presence. Default true' },
          n: { type: 'integer', description: 'Optional: Max rows. Default 10, max 50' },
          group_id: { type: 'string', description: 'Optional: Keyword group ID' },
          ...DATE_RANGE_SCHEMA,
        },
        required: ['campaign_id'],
      },
    };
  }

  static getCampaignWidgetsDefinition() {
    return {
      name: 'seomonitor_get_campaign_widgets',
      title: 'Get Campaign Widgets',
      annotations: { title: 'Get Campaign Widgets', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Campaign overview widgets in one call: organic/blended visibility, average Google rank, SERP-feature visibility breakdowns, AI Overview mention percent, AI Search mention percent, and organic/AIO/AIS share of voice with competitor domains. The share_of_voice block is computed on desktop (the underlying endpoint defaults to desktop and this tool does not pass a device); seomonitor_get_share_of_voice with device=mobile gives the mobile figure. feature_visibility_breakdown values are search-volume-weighted visibility scores per SERP feature, not the share of keywords that have the feature; seomonitor_find_keywords filters count keywords per feature. Suited to high-level summaries. Keyword rows come from seomonitor_get_keyword_data, seomonitor_find_keywords and seomonitor_get_top_keywords, per-engine AI Search from seomonitor_get_ai_search_engine_performance, and citation source and landing-page evidence from seomonitor_get_top_cited_landing_pages.',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: { type: 'integer', description: 'Required campaign ID' },
          group_id: { type: 'string', description: 'Optional: Keyword group ID' },
          ...SEGMENT_FILTER_SCHEMA,
          ai_search_engine: { type: 'string', enum: [...AI_SEARCH_ENGINES], description: 'Optional: AI Search engine/provider for AIS widgets: openai=ChatGPT, gemini, perplexity, or claude' },
          date: { type: 'string', description: 'Optional: Snapshot date (YYYY-MM-DD) for share of voice. Defaults to end_date' },
          ...DATE_RANGE_SCHEMA,
        },
        required: ['campaign_id'],
      },
    };
  }

  static getAiSearchEnginePerformanceDefinition() {
    return {
      name: 'seomonitor_get_ai_search_engine_performance',
      title: 'Get AI Search Engine Performance',
      annotations: { title: 'Get AI Search Engine Performance', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Compare brand performance across AI Search engines: ChatGPT (openai), Gemini, Perplexity, and Claude. Suited to "ChatGPT vs Gemini vs Perplexity vs Claude" questions. Returns per-engine presence/citation trend summaries, each row filtered to that engine, plus enabled_providers/active_provider for the campaign. Every row carries an "enabled" flag: enabled:false means the campaign does not track that engine. Every row also carries "access": access:not_entitled means the account cannot read this engine at group level, so that row is empty for a reason unrelated to visibility. seomonitor_get_ai_search_positioning and seomonitor_get_keyword_ai_search_data (with ai_search_llm) are gated separately and may return data for that engine.',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: { type: 'integer', description: 'Required campaign ID' },
          engines: { type: 'string', description: 'Optional: Comma-separated engines to compare, from openai, gemini, perplexity, claude only. Default: all four. Use openai for ChatGPT; any other name is rejected, not guessed' },
          group_id: { type: 'string', description: 'Optional: Keyword group ID. Use 0 for all keywords. Defaults to 0' },
          ...DATE_RANGE_SCHEMA,
        },
        required: ['campaign_id'],
      },
    };
  }

  static getTopCitedLandingPagesDefinition() {
    return {
      name: 'seomonitor_get_top_cited_landing_pages',
      title: 'Get Top Cited Landing Pages',
      annotations: { title: 'Get Top Cited Landing Pages', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Cited pages and domains for Google AI Overview and AI Search, aggregated from the citation URLs in the keyword endpoints so large links arrays stay out of the response. Answers questions such as "which pages are cited", "where are we cited", "which sources are cited" and "are our pages cited". Accepts keyword_ids from a prior result to scope to those keywords. only_campaign_domain:false returns all cited sources; only_campaign_domain:true checks the tracked campaign domain.',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: { type: 'integer', description: 'Required campaign ID' },
          source: { type: 'string', enum: ['aio', 'ais', 'both'], description: 'Optional: Citation source to aggregate. Default both' },
          group_id: { type: 'string', description: 'Optional: Keyword group ID' },
          keyword_ids: { type: 'string', description: 'Optional: Comma-separated keyword IDs' },
          only_campaign_domain: { type: 'boolean', description: 'Optional: true/default: only URLs matching the tracked campaign domain. false: include all cited URLs' },
          domain_filter: { type: 'string', description: 'Optional: Domain/host filter, e.g. example.com. Overrides campaign-domain matching when provided' },
          n: { type: 'integer', description: 'Optional: How many URLs to return. Default 20, max 100' },
          ...DATE_RANGE_SCHEMA,
        },
        required: ['campaign_id'],
      },
    };
  }

  static getAiSearchPositioningDefinition() {
    return {
      name: 'seomonitor_get_ai_search_positioning',
      title: 'Get AI Search Positioning',
      annotations: { title: 'Get AI Search Positioning', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Per-keyword AI Search positioning in one call: for each keyword, whether the brand was NAMED in the answer, whether one of our URLs was CITED as a source, at what citation rank, and which competitor domains were cited alongside. Suited to "how are we positioned in AI Search", "are we mentioned or just cited" and "who is cited instead of us". Naming and citing diverge constantly, so each keyword is bucketed as both / mentioned_not_cited / cited_not_mentioned / neither. Does not return the answer text; seomonitor_get_keyword_ai_search_data with include_raw_content does.',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: { type: 'integer', description: 'Required campaign ID' },
          group_id: { type: 'string', description: 'Optional: Keyword group ID. Scope to a group — most keywords are absent from AI answers, so a whole-campaign pull is mostly empty rows' },
          keyword_ids: { type: 'string', description: 'Optional: Comma-separated keyword IDs, e.g. to follow up on "those keywords" from a previous result' },
          ai_search_llm: { type: 'string', enum: [...AI_SEARCH_ENGINES], description: 'Optional: Which engine to read (openai = ChatGPT). Defaults to the campaign\'s active provider' },
          bucket: { type: 'string', enum: ['both', 'mentioned_not_cited', 'cited_not_mentioned', 'neither', 'any_presence'], description: 'Optional: Return only keywords in this bucket. any_presence means named or cited' },
          limit: { type: 'integer', description: 'Optional: Max keyword rows per page. Default 25, max 100 (a page may come back smaller to fit the response budget — trust "returned")' },
          offset: { type: 'integer', description: 'Optional: Row offset for paging. Default 0' },
          ...DATE_RANGE_SCHEMA,
        },
        required: ['campaign_id'],
      },
    };
  }

  static getAllDefinitions() {
    return [
      this.getTopKeywordsDefinition(),
      this.getFindKeywordsDefinition(),
      this.getTopAiSearchKeywordsDefinition(),
      this.getCampaignWidgetsDefinition(),
      this.getAiSearchEnginePerformanceDefinition(),
      this.getTopCitedLandingPagesDefinition(),
      this.getAiSearchPositioningDefinition(),
    ];
  }

  static async executeGetTopKeywords(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id, metric } = args;
    const { startDate, endDate } = dateArgs(args);
    const limit = clampedNumber(args.n, 10, 1, 50);
    const direction = args.direction === 'bottom' ? 'bottom' : 'top';
    const orderByMap: Record<string, string> = {
      volume: 'search_volume',
      rank: 'rank',
      opportunity: 'opportunity',
      yoy: 'year-over-year',
      rank_trend: 'rank_trend',
    };
    const orderBy = orderByMap[metric];
    if (!orderBy) throw new Error(`metric must be one of: ${TOP_KEYWORD_METRICS.join(', ')}`);
    const wantTop = direction === 'top';
    const bestIsAsc = metric === 'rank';
    const orderDirection: 'asc' | 'desc' = bestIsAsc === wantTop ? 'asc' : 'desc';

    const rows = await seoClient.getKeywordData(campaign_id, {
      startDate,
      endDate,
      search: args.search,
      groupId: args.group_id,
      device: args.device === 'mobile' ? 'mobile' : undefined,
      orderBy,
      orderDirection,
      limit,
    });

    const list = Array.isArray(rows) ? rows : [];
    const keywords = list.slice(0, limit).map((k: any) => ({
      keyword: k.keyword,
      keyword_id: k.keyword_id,
      search_volume: k.search_data?.search_volume ?? null,
      desktop_rank: k.ranking_data?.desktop?.rank ?? null,
      mobile_rank: k.ranking_data?.mobile?.rank ?? null,
      opportunity: k.opportunity ?? null,
    }));

    return textResult({
      metric,
      order_by: orderBy,
      order_direction: orderDirection,
      direction,
      count: keywords.length,
      complete: true,
      note: `True ${direction} ${keywords.length} by ${orderBy}, ranked server-side across all tracked keywords.`,
      keywords,
    });
  }

  static async executeFindKeywords(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id } = args;
    const intent = args.intent as string | undefined;
    const device: string = args.device === 'mobile' ? 'mobile' : 'desktop';
    const limit = clampedNumber(args.limit, 50, 1, 100);
    const { rows, complete } = await fetchAllKeywords(seoClient, campaign_id, args);

    const rankMax = args.rank_max != null ? Number(args.rank_max) : null;
    const rankMin = args.rank_min != null ? Number(args.rank_min) : null;
    const notRanking = asBoolean(args.not_ranking);
    const volumeMin = args.volume_min != null ? Number(args.volume_min) : null;
    const volumeMax = args.volume_max != null ? Number(args.volume_max) : null;
    const opportunityMin = args.opportunity_min != null ? Number(args.opportunity_min) : null;
    const serpFeature = args.serp_feature as string | undefined;
    const rankBand = args.rank_band as string | undefined;
    const brand = asBoolean(args.brand);
    const aioPresence = asBoolean(args.aio_presence);
    const aisPresence = asBoolean(args.ais_presence);
    const inAio = asBoolean(args.in_aio);
    const inAiSearch = asBoolean(args.in_ai_search);
    const myBrandInAio = asBoolean(args.my_brand_in_aio);
    const myBrandInAiSearch = asBoolean(args.my_brand_in_ai_search);
    const onlyMainKeywords = asBoolean(args.only_main_keywords);
    // The API reports "not ranking" as the tracked depth cap (e.g. 101), so the
    // max observed rank marks the not-ranking sentinel.
    const capRank = rows.reduce((m: number, k: any) => {
      const r = k?.ranking_data?.[device]?.rank;
      return typeof r === 'number' && r > m ? r : m;
    }, -Infinity);

    const rankOf = (k: any) => k?.ranking_data?.[device]?.rank;
    const isRanking = (r: unknown) => typeof r === 'number' && r < capRank;

    const matched = rows.filter((k: any) => {
      // Close variations carry their parent's id in main_keyword_id; the app's
      // Strategy-page cards count main keywords only, so this filter is what
      // makes counts app-comparable.
      if (onlyMainKeywords === true && k.main_keyword_id != null) return false;
      if (intent && k.search_intent !== intent) return false;
      const r = rankOf(k);
      if (notRanking === true && isRanking(r)) return false;
      if (notRanking === false && !isRanking(r)) return false;
      if (rankMax != null && !(isRanking(r) && (r as number) <= rankMax)) return false;
      if (rankMin != null && !(typeof r === 'number' && r >= rankMin)) return false;
      if (!rankBandMatches(r, capRank, rankBand)) return false;
      const vol = k.search_data?.search_volume;
      if (volumeMin != null && !(typeof vol === 'number' && vol >= volumeMin)) return false;
      if (volumeMax != null && !(typeof vol === 'number' && vol <= volumeMax)) return false;
      if (opportunityMin != null) {
        const score = opportunityScore(k);
        if (!(score != null && score >= opportunityMin)) return false;
      }
      if (serpFeature && !hasSerpFeature(k, device, serpFeature)) return false;
      const keywordBrand = keywordBrandFlag(k);
      if (brand != null && keywordBrand != null && keywordBrand !== brand) return false;
      if (aioPresence === true && !hasAioPresence(k, device)) return false;
      if (aioPresence === false && hasAioPresence(k, device)) return false;
      if (aisPresence === true && k.ai_search?.any_brand_presence !== true && k.ai_search?.my_brand_presence !== true) return false;
      if (aisPresence === false && (k.ai_search?.any_brand_presence === true || k.ai_search?.my_brand_presence === true)) return false;
      if (inAio === true && k.ai_overview?.[device]?.any_brand_present !== true) return false;
      if (inAio === false && k.ai_overview?.[device]?.any_brand_present === true) return false;
      if (inAiSearch === true && k.ai_search?.any_brand_presence !== true) return false;
      if (inAiSearch === false && k.ai_search?.any_brand_presence === true) return false;
      if (myBrandInAio === true && k.ai_overview?.[device]?.my_brand_present !== true) return false;
      if (myBrandInAio === false && k.ai_overview?.[device]?.my_brand_present === true) return false;
      if (myBrandInAiSearch === true && k.ai_search?.my_brand_presence !== true) return false;
      if (myBrandInAiSearch === false && k.ai_search?.my_brand_presence === true) return false;
      return true;
    });

    // The whole matched set is already in memory, so page it here rather than
    // making the caller re-run the scan. keyword_id breaks ties (and is the
    // fallback order) so successive offsets can never overlap or skip a row.
    const orderBy = FIND_ORDER_FIELDS.includes(args.order_by) ? args.order_by : null;
    const descending = String(args.order_direction ?? 'desc').toLowerCase() !== 'asc';
    const sortKey = (k: any) => {
      if (orderBy === 'search_volume') return k.search_data?.search_volume ?? null;
      if (orderBy === 'rank') return k.ranking_data?.[device]?.rank ?? null;
      if (orderBy === 'opportunity') return opportunityScore(k);
      if (orderBy === 'keyword') return k.keyword ?? null;
      return null;
    };
    if (orderBy) {
      matched.sort((a: any, b: any) => {
        const x = sortKey(a);
        const y = sortKey(b);
        // Nulls last regardless of direction — an unranked keyword is not "best".
        if (x == null && y == null) return Number(a.keyword_id) - Number(b.keyword_id);
        if (x == null) return 1;
        if (y == null) return -1;
        const cmp = typeof x === 'string' || typeof y === 'string'
          ? String(x).localeCompare(String(y))
          : Number(x) - Number(y);
        if (cmp !== 0) return descending ? -cmp : cmp;
        return Number(a.keyword_id) - Number(b.keyword_id);
      });
    } else {
      matched.sort((a: any, b: any) => Number(a.keyword_id) - Number(b.keyword_id));
    }

    const offset = Math.max(0, Math.trunc(Number(args.offset ?? 0)) || 0);
    const keywords = matched.slice(offset, offset + limit).map((k: any) => ({
      keyword: k.keyword,
      keyword_id: k.keyword_id,
      intent: k.search_intent ?? null,
      desktop_rank: k.ranking_data?.desktop?.rank ?? null,
      mobile_rank: k.ranking_data?.mobile?.rank ?? null,
      search_volume: k.search_data?.search_volume ?? null,
      opportunity: k.opportunity ?? null,
      brand: keywordBrandFlag(k) ?? null,
      aio_presence: hasAioPresence(k, device),
      // Same rule as the ais_presence filter: either flag true. `any ?? my` never read my (any is always a boolean).
      ais_presence: k.ai_search?.any_brand_presence == null && k.ai_search?.my_brand_presence == null
        ? null
        : (k.ai_search?.any_brand_presence === true || k.ai_search?.my_brand_presence === true),
      in_aio: k.ai_overview?.[device]?.any_brand_present ?? null,
      in_ai_search: k.ai_search?.any_brand_presence ?? null,
      my_brand_in_aio: k.ai_overview?.[device]?.my_brand_present ?? null,
      my_brand_in_ai_search: k.ai_search?.my_brand_presence ?? null,
    }));

    return fitPagedResult((page: any[]) => ({
      filters: {
        intent,
        rank_max: rankMax,
        rank_min: rankMin,
        not_ranking: notRanking,
        volume_min: volumeMin,
        volume_max: volumeMax,
        opportunity_min: opportunityMin,
        serp_feature: serpFeature,
        rank_band: rankBand,
        brand,
        aio_presence: aioPresence,
        ais_presence: aisPresence,
        in_aio: inAio,
        in_ai_search: inAiSearch,
        my_brand_in_aio: myBrandInAio,
        my_brand_in_ai_search: myBrandInAiSearch,
        group_id: args.group_id,
        device,
      },
      total_scanned: rows.length,
      total_matched: matched.length,
      returned: page.length,
      offset,
      order_by: orderBy ?? 'keyword_id',
      order_direction: orderBy ? (descending ? 'desc' : 'asc') : 'asc',
      has_more: offset + page.length < matched.length,
      complete,
      note: `Scanned ${rows.length} tracked keywords; ${matched.length} matched. Ranks are ${device}; the secondary device is often tracked to a shallower depth (primary_device and max_tracked_position_* in seomonitor_get_tracked_campaigns). A rank of ${capRank === -Infinity ? 'n/a' : capRank} is treated as not ranking. has_more stays true while matches remain beyond offset + returned; returned can be smaller than limit when a page would not fit the response budget.`,
      keywords: page,
    }), keywords);
  }

  static async executeGetTopAiSearchKeywords(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id } = args;
    const limit = clampedNumber(args.n, 10, 1, 50);
    const myOnly = asBoolean(args.only_my_brand) !== false;
    const { rows, complete } = await fetchAllKeywords(seoClient, campaign_id, args);
    const present = (k: any) => myOnly ? k.ai_search?.my_brand_presence === true : k.ai_search?.any_brand_presence === true;
    const matched = rows
      .filter(present)
      .sort((a: any, b: any) => (b.search_data?.search_volume ?? 0) - (a.search_data?.search_volume ?? 0));
    const keywords = matched.slice(0, limit).map((k: any) => ({
      keyword: k.keyword,
      keyword_id: k.keyword_id,
      search_volume: k.search_data?.search_volume ?? null,
      ai_search_rank: k.ai_search?.rank ?? null,
      my_brand_present: k.ai_search?.my_brand_presence ?? null,
      any_brand_present: k.ai_search?.any_brand_presence ?? null,
      sentiment: k.ai_search?.sentiment_of_my_brand ?? null,
    }));

    return textResult({
      scope: myOnly ? 'my_brand_present' : 'any_brand_present',
      total_scanned: rows.length,
      total_matched: matched.length,
      returned: keywords.length,
      complete,
      note: `Scanned ${rows.length} keywords; ${matched.length} have ${myOnly ? 'your brand' : 'a brand'} present in AI Search.`,
      keywords,
    });
  }

  static async executeGetCampaignWidgets(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id } = args;
    const { startDate, endDate } = dateArgs(args);
    const groupId = args.group_id;
    const segments = segmentOptions(args);
    const provider = AI_SEARCH_ENGINES.includes(args.ai_search_engine) ? args.ai_search_engine : undefined;
    const sovDate = args.date || endDate;

    const [camp, vis, aio, ais, sov] = await Promise.all([
      safe('tracked_campaign', seoClient.getTrackedCampaigns({ campaign_ids: String(campaign_id) })),
      safe('daily_visibility', seoClient.getDailyGroupVisibility(campaign_id, { startDate, endDate, groupId, ...segments })),
      safe('aio_mentions', seoClient.getDailyGroupVisibilityAioMentions(campaign_id, { startDate, endDate, groupId, ...segments })),
      safe('ai_search_mentions', seoClient.getDailyGroupAisMentions(campaign_id, { startDate, endDate, groupId, ...segments, provider })),
      safe('share_of_voice', seoClient.getShareOfVoice(campaign_id, { date: sovDate })),
    ]);
    const errors = [camp, vis, aio, ais, sov]
      .filter((r) => r.error)
      .reduce((acc: Record<string, string>, r) => ({ ...acc, [r.label]: String(r.error) }), {});
    const last = (arr: any) => Array.isArray(arr) && arr.length ? arr[arr.length - 1] : null;
    const campValue: any = camp.value;
    const sovValue: any = sov.value;
    const campObj = Array.isArray(campValue) ? campValue[0] : (campValue?.data?.[0] ?? null);
    const visLast = last(vis.value);
    const aioLast = last(aio.value);
    const aisLast = last(ais.value);
    const sovTop = (s: any) => (
      Array.isArray(s?.domains)
        ? s.domains.slice(0, 5).map((d: any) => ({
          domain: d.domain,
          share_of_voice: d.share_of_voice,
          is_us: d.is_campaign_website,
        }))
        : null
    );

    return textResult({
      visibility: visLast?.visibility ?? null,
      visibility_source: visLast ? 'daily_visibility_requested_range' : null,
      current_campaign_visibility: campObj?.visibility ?? null,
      avg_rank: visLast?.avg_rank ?? null,
      feature_visibility: visLast?.feature_visibility ?? null,
      feature_visibility_breakdown: visLast?.feature_visibility_breakdown ?? null,
      aio_mention_pct: aioLast?.aio_mentions_visibility ?? null,
      ai_search_mention_pct: aisLast?.brand_presence_visibility ?? null,
      // Not an aggregate: with no ai_search_engine the API answers for the
      // campaign's active provider, which is what made these numbers read as
      // "blended across engines".
      ai_search_engine: provider ?? 'campaign_active_provider',
      total_keywords: sovValue ? sovValue.total_keywords ?? null : null,
      total_search_volume: sovValue ? sovValue.total_search_volume ?? null : null,
      share_of_voice: sovValue ? {
        organic: sovTop(sovValue.organic_share_of_voice),
        ai_overview: sovTop(sovValue.ai_overview_share_of_voice),
        ai_search: sovTop(sovValue.ai_search_share_of_voice),
      } : null,
      filters: { group_id: groupId, ...segments },
      as_of: { range: `${startDate}..${endDate}`, sov_date: sovDate },
      errors: Object.keys(errors).length ? errors : undefined,
    });
  }

  static async executeGetAiSearchEnginePerformance(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id } = args;
    const { startDate, endDate } = dateArgs(args);
    const groupId: string = args.group_id || '0';
    // An ai_search_llm the API can't parse is NOT rejected — it silently falls
    // back to the campaign's active provider, so "chatgpt" or a typo would come
    // back carrying another engine's numbers under the wrong label. Resolve the
    // one safe alias and refuse the rest rather than querying them.
    const requestedEngines: string[] = (args.engines || AI_SEARCH_ENGINES.join(','))
      .split(',')
      .map((engine: string) => engine.trim().toLowerCase())
      .filter(Boolean)
      .map((engine: string) => (engine === 'chatgpt' ? 'openai' : engine));
    const engines = [...new Set(requestedEngines.filter((e) => AI_SEARCH_ENGINES.includes(e as any)))];
    const ignoredEngines = [...new Set(requestedEngines.filter((e) => !AI_SEARCH_ENGINES.includes(e as any)))];
    if (!engines.length) {
      throw new Error(`No recognised AI Search engine in "${args.engines}". Valid engines: ${AI_SEARCH_ENGINES.join(', ')} (use openai for ChatGPT).`);
    }
    const last = (arr: any) => Array.isArray(arr) && arr.length ? arr[arr.length - 1] : null;

    const groupData = await safe('group_data', seoClient.getGroupData(campaign_id, groupId, { startDate, endDate }));
    const groupFirstForProviders: any = Array.isArray(groupData.value) ? groupData.value[0] : null;
    const enabledProviders: string[] | null = groupFirstForProviders?.ai_search?.enabled_providers ?? null;
    // The API honours ai_search_llm even for a provider the campaign never
    // enabled — it returns empty rows rather than an error. Without this flag a
    // zero reads as "no visibility on Perplexity" instead of "Perplexity isn't
    // tracked here".
    const isEnabled = (engine: string): boolean | null => (
      Array.isArray(enabledProviders) ? enabledProviders.includes(engine) : null
    );

    const engineRows = await Promise.all(engines.map(async (engine) => {
      const [mentions, citations] = await Promise.all([
        safe(`${engine}_mentions`, seoClient.getDailyGroupAisMentions(campaign_id, { startDate, endDate, groupId, provider: engine })),
        safe(`${engine}_citations`, seoClient.getDailyGroupAisCitations(campaign_id, { startDate, endDate, groupId, provider: engine })),
      ]);
      const mentionRows = mentions.value;
      const citationRows = citations.value;
      const mentionLast = last(mentionRows);
      const citationLast = last(citationRows);
      const failures = [mentions, citations].filter((r) => r.error);
      // A 403 is an entitlement boundary, not an empty result. These group-level
      // endpoints are gated separately from the per-keyword ones, so the account
      // can be barred here and still able to read the same engine keyword by
      // keyword. Unflagged, the row is indistinguishable from real zero visibility.
      const access = failures.some((r) => r.status === 403)
        ? 'not_entitled'
        : (failures.length ? 'error' : 'ok');
      return {
        engine,
        enabled: isEnabled(engine),
        access,
        brand_presence_latest: mentionLast?.brand_presence_visibility ?? null,
        source_citation_latest: citationLast?.source_citation_visibility ?? citationLast?.citation_visibility ?? null,
        mentions_points: Array.isArray(mentionRows) ? mentionRows.length : 0,
        citations_points: Array.isArray(citationRows) ? citationRows.length : 0,
        errors: failures.reduce((acc: Record<string, string>, r) => ({ ...acc, [r.label]: String(r.error) }), {}),
      };
    }));

    const blockedEngines = engineRows.filter((row) => row.access === 'not_entitled').map((row) => row.engine);

    return textResult({
      as_of: { start_date: startDate, end_date: endDate },
      group_id: groupId,
      enabled_providers: enabledProviders,
      active_provider: groupFirstForProviders?.ai_search?.active_provider ?? null,
      ignored_engines: ignoredEngines.length ? ignoredEngines : undefined,
      note: 'openai maps to ChatGPT. Each engine row is filtered to that engine, so the numbers are per-engine, not blended. enabled:false means the campaign does not track that engine, so its figures are residual, not a live signal. enabled:null means the enablement list could not be read. access:ok means the numbers are real; access:not_entitled means this account cannot read the group-level figures for that engine, so its nulls and zeros carry no information; access:error means the call failed for another reason (see that row\'s errors). Engines in ignored_engines were not queried.',
      retry_not_entitled_with: blockedEngines.length
        ? { engines: blockedEngines, tools: ['seomonitor_get_ai_search_positioning', 'seomonitor_get_keyword_ai_search_data'], how: 'These tools take ai_search_llm set to the blocked engine. They are gated separately from the group-level endpoints and often return data for an engine this tool cannot read.' }
        : undefined,
      engines: engineRows,
      errors: groupData.error ? { group_data: String(groupData.error) } : undefined,
    });
  }

  static async executeGetTopCitedLandingPages(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id } = args;
    const { startDate, endDate } = dateArgs(args);
    const source: string = ['aio', 'ais', 'both'].includes(args.source) ? args.source : 'both';
    const n = clampedNumber(args.n, 20, 1, 100);
    const groupId = args.group_id;
    const keywordIds = args.keyword_ids;
    const onlyCampaignDomain = asBoolean(args.only_campaign_domain) !== false;
    let host = normalizeHost(args.domain_filter);

    if (!host && onlyCampaignDomain) {
      const campaigns: any = await seoClient.getTrackedCampaigns({ campaign_ids: String(campaign_id), limit: 1 });
      const campaign = Array.isArray(campaigns) ? campaigns[0] : campaigns?.data?.[0];
      host = normalizeHost(campaign?.campaign_info?.domain ?? campaign?.domain);
    }

    const pageSize = 1000;
    const maxRows = 5000;
    const rows: Array<{ source: string; row: any }> = [];
    // One source erroring upstream (e.g. AIO not provisioned for the campaign
    // returns HTTP 500) must not sink citations from the other source.
    const sourceErrors: Record<string, string> = {};
    async function collectPages(kind: 'aio' | 'ais') {
      let offset = 0;
      try {
        for (;;) {
          const page = kind === 'aio'
            ? await seoClient.getKeywordAiOverview(campaign_id, { startDate, endDate, groupId, keywordIds, limit: pageSize, offset, skipHtml: true })
            : await seoClient.getKeywordAiSearch(campaign_id, { startDate, endDate, groupId, keywordIds, limit: pageSize, offset, skipHtml: true });
          const pageRows = Array.isArray(page) ? page : [];
          rows.push(...pageRows.map((row: any) => ({ source: kind, row })));
          if (pageRows.length < pageSize || rows.length >= maxRows) break;
          offset += pageSize;
        }
      } catch (e: any) {
        sourceErrors[kind] = String(e?.response?.status || e?.message || 'failed');
      }
    }

    if (source === 'aio' || source === 'both') await collectPages('aio');
    if (source === 'ais' || source === 'both') await collectPages('ais');
    if (Object.keys(sourceErrors).length && rows.length === 0 && source !== 'both') {
      throw new Error(`Citation source ${source} failed upstream: HTTP ${sourceErrors[source]}`);
    }

    const byUrl = new Map<string, {
      url: string;
      citation_count: number;
      aio_citations: number;
      ais_citations: number;
      keyword_ids: Set<string>;
      sample_keywords: Set<string>;
    }>();

    for (const item of rows) {
      const urls = collectCitationUrls(item.row).filter((url) => typeof url === 'string' && /^https?:\/\//i.test(url));
      for (const url of urls) {
        if (!hostMatches(url, host)) continue;
        const current = byUrl.get(url) ?? {
          url,
          citation_count: 0,
          aio_citations: 0,
          ais_citations: 0,
          keyword_ids: new Set<string>(),
          sample_keywords: new Set<string>(),
        };
        current.citation_count += 1;
        if (item.source === 'aio') current.aio_citations += 1;
        if (item.source === 'ais') current.ais_citations += 1;
        if (item.row?.keyword_id != null) current.keyword_ids.add(String(item.row.keyword_id));
        if (item.row?.keyword) current.sample_keywords.add(String(item.row.keyword));
        byUrl.set(url, current);
      }
    }

    const pages = [...byUrl.values()]
      .sort((a, b) => b.citation_count - a.citation_count)
      .slice(0, n)
      .map((page) => ({
        url: page.url,
        citation_count: page.citation_count,
        aio_citations: page.aio_citations,
        ais_citations: page.ais_citations,
        keyword_count: page.keyword_ids.size,
        sample_keywords: [...page.sample_keywords].slice(0, 5),
      }));

    return textResult({
      source,
      host_filter: host,
      total_keyword_rows_scanned: rows.length,
      returned: pages.length,
      source_errors: Object.keys(sourceErrors).length ? sourceErrors : undefined,
      pages,
    });
  }

  static async executeGetAiSearchPositioning(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id } = args;
    const { startDate, endDate } = dateArgs(args);
    const limit = clampedNumber(args.limit, 25, 1, 100);
    const offset = Math.max(0, Math.trunc(Number(args.offset ?? 0)) || 0);
    const provider = AI_SEARCH_ENGINES.includes(args.ai_search_llm) ? args.ai_search_llm : undefined;

    const [campaigns, rowsRaw] = await Promise.all([
      safe('campaign', seoClient.getTrackedCampaigns({ campaign_ids: String(campaign_id), limit: 1 })),
      seoClient.getKeywordAiSearch(campaign_id, {
        startDate,
        endDate,
        groupId: args.group_id,
        keywordIds: args.keyword_ids,
        limit: 1000,
        skipHtml: true,
        provider,
      }),
    ]);
    const campaignValue: any = campaigns.value;
    const campaign = Array.isArray(campaignValue) ? campaignValue[0] : campaignValue?.data?.[0];
    const host = normalizeHost(campaign?.campaign_info?.domain ?? campaign?.domain);
    const rows = Array.isArray(rowsRaw) ? rowsRaw : [];

    // One row per keyword, collapsing the weekly snapshots: the latest week
    // carries the current position, but "were we ever named/cited in range"
    // is the question people actually ask, so keep both.
    const analysed = rows.map((row: any) => {
      const weeks = Array.isArray(row?.ai_search_data) ? [...row.ai_search_data] : [];
      weeks.sort((a: any, b: any) => String(a?.date ?? '').localeCompare(String(b?.date ?? '')));
      const latest = weeks.length ? weeks[weeks.length - 1] : null;
      const allCitations = weeks.flatMap((w: any) => (Array.isArray(w?.citations) ? w.citations : []))
        .filter((url: any) => typeof url === 'string' && /^https?:\/\//i.test(url));
      const ourUrls = [...new Set(allCitations.filter((url: string) => hostMatches(url, host)))];
      const competitorDomains = [...new Set(
        allCitations.filter((url: string) => !hostMatches(url, host)).map((url: string) => normalizeHost(url)).filter(Boolean),
      )] as string[];
      const mentionedEver = weeks.some((w: any) => w?.my_brand_present === true);
      const mentionedLatest = latest?.my_brand_present === true;
      const cited = ourUrls.length > 0;
      // rank 100 is the sentinel for "main domain not among the top cited" —
      // a subdomain of ours can still be in citations at that rank.
      const rank = typeof latest?.rank === 'number' ? latest.rank : null;
      const bucket = mentionedEver && cited ? 'both'
        : mentionedEver ? 'mentioned_not_cited'
          : cited ? 'cited_not_mentioned'
            : 'neither';
      return {
        keyword: row?.keyword,
        keyword_id: row?.keyword_id,
        bucket,
        mentioned: mentionedEver,
        mentioned_latest_week: mentionedLatest,
        cited: cited,
        main_domain_citation_rank: rank,
        our_cited_urls: ourUrls.slice(0, 3),
        competitor_domains_cited: competitorDomains.slice(0, 6),
        weeks_in_range: weeks.length,
        latest_week: latest?.date ?? null,
      };
    });

    const wanted = args.bucket;
    const filtered = !wanted ? analysed
      : wanted === 'any_presence' ? analysed.filter((k) => k.bucket !== 'neither')
        : analysed.filter((k) => k.bucket === wanted);

    const summary = analysed.reduce((acc: Record<string, number>, k) => {
      acc[k.bucket] = (acc[k.bucket] ?? 0) + 1;
      return acc;
    }, { both: 0, mentioned_not_cited: 0, cited_not_mentioned: 0, neither: 0 });

    const page = filtered.slice(offset, offset + limit);
    return fitPagedResult((rowsPage: any[]) => ({
      as_of: { start_date: startDate, end_date: endDate },
      campaign_domain: host,
      ai_search_llm: provider ?? 'campaign_active_provider',
      group_id: args.group_id ?? null,
      keywords_analysed: analysed.length,
      bucket_totals: summary,
      bucket_filter: wanted ?? null,
      matched: filtered.length,
      returned: rowsPage.length,
      offset,
      has_more: offset + rowsPage.length < filtered.length,
      note: 'mentioned = the brand was NAMED in the answer. cited = one of our URLs was listed as a source. The two are independent. main_domain_citation_rank 100 means the main domain was not among the top cited sources even when a subdomain URL was; our_cited_urls lists those URLs. competitor_domains_cited lists every non-campaign domain cited here, tracked competitor or not.',
      keywords: rowsPage,
    }), page, 32000);
  }

  static async execute(toolName: string, args: any, seoClient: SEOMonitorClient) {
    switch (toolName) {
      case 'seomonitor_get_ai_search_positioning':
        return this.executeGetAiSearchPositioning(args, seoClient);
      case 'seomonitor_get_top_keywords':
        return this.executeGetTopKeywords(args, seoClient);
      case 'seomonitor_find_keywords':
        return this.executeFindKeywords(args, seoClient);
      case 'seomonitor_get_top_ai_search_keywords':
        return this.executeGetTopAiSearchKeywords(args, seoClient);
      case 'seomonitor_get_campaign_widgets':
        return this.executeGetCampaignWidgets(args, seoClient);
      case 'seomonitor_get_ai_search_engine_performance':
        return this.executeGetAiSearchEnginePerformance(args, seoClient);
      case 'seomonitor_get_top_cited_landing_pages':
        return this.executeGetTopCitedLandingPages(args, seoClient);
      default:
        throw new Error(`Unknown composite tool: ${toolName}`);
    }
  }
}
