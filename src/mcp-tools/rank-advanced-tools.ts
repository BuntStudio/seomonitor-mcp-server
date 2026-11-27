import { SEOMonitorClient } from '../clients/seomonitor-client.js';

/**
 * Merge consecutive days whose data is identical into one { from, to, days, ... }
 * period. AIO links and SERP features rarely change day to day, so a 28-day
 * window repeats the same record ~28 times per keyword and device. Only
 * calendar-adjacent dates merge: some endpoints (e.g. /keywords/aio) list only
 * the dates that had data, and a gap must not be folded into a period.
 */
function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function collapseUnchangedDays(days: Array<{ date: string; [key: string]: any }>): any[] {
  const periods: any[] = [];
  let previous: string | null = null;
  for (const { date, ...rest } of [...days].sort((a, b) => a.date.localeCompare(b.date))) {
    const signature = JSON.stringify(rest);
    const last = periods[periods.length - 1];
    if (last && signature === previous && nextDay(last.to) === date) {
      last.to = date;
      last.days += 1;
    } else {
      periods.push({ from: date, to: date, days: 1, ...rest });
      previous = signature;
    }
  }
  return periods;
}

/**
 * Advanced Rank Tracking Tools - Phase 3 Implementation
 * SERP features, competition analysis, and advanced ranking data
 */
export class RankAdvancedTools {
  /**
   * Get keywords competition tool definition
   */
  static getKeywordsCompetitionDefinition() {
    return {
      name: 'seomonitor_get_keywords_competition',
      title: 'Get Keywords Competition',
      annotations: { title: 'Get Keywords Competition', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Competitor analysis for keywords',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: {
            type: 'integer',
            description: 'Required campaign ID',
          },
          start_date: {
            type: 'string',
            description: 'Start date (YYYY-MM-DD)',
          },
          end_date: {
            type: 'string',
            description: 'End date (YYYY-MM-DD)',
          },
          keyword_ids: {
            type: 'string',
            description: 'Optional: Specific keyword IDs',
          },
          competitor_domains: {
            type: 'string',
            description: 'Optional: Competitor domains (comma-separated)',
          },
          device: {
            type: 'string',
            description: 'Required: Device type (desktop or mobile)',
          },
          group_id: {
            type: 'string',
            description: 'Optional: Specific group ID',
          },
          limit: {
            type: 'integer',
            description: 'Optional: Results limit',
          },
          offset: {
            type: 'integer',
            description: 'Optional: Pagination offset',
          },
        },
        required: ['campaign_id', 'device', 'start_date', 'end_date'],
      },
    };
  }

  /**
   * Get SERP feature presence tool definition
   */
  static getSerpFeaturePresenceDefinition() {
    return {
      name: 'seomonitor_get_serp_feature_presence',
      title: 'Get SERP Feature Presence',
      annotations: { title: 'Get SERP Feature Presence', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'SERP feature presence per keyword over time, on desktop and mobile. Consecutive days with identical features are merged into one period: serp_data is a list of { from, to, days, desktop, mobile } entries, where days is the number of dates in the period.',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: {
            type: 'integer',
            description: 'Required campaign ID',
          },
          start_date: {
            type: 'string',
            description: 'Start date (YYYY-MM-DD)',
          },
          end_date: {
            type: 'string',
            description: 'End date (YYYY-MM-DD)',
          },
          keyword_ids: {
            type: 'string',
            description: 'Optional: Specific keyword IDs',
          },
          group_id: {
            type: 'string',
            description: 'Optional: Specific group ID',
          },
          limit: {
            type: 'integer',
            description: 'Optional: Results limit (max 1000)',
          },
          offset: {
            type: 'integer',
            description: 'Optional: Pagination offset',
          },
        },
        required: ['campaign_id', 'start_date', 'end_date'],
      },
    };
  }

  /**
   * Get top results tool definition
   */
  static getTopResultsDefinition() {
    return {
      name: 'seomonitor_get_top_results',
      title: 'Get Top Results',
      annotations: { title: 'Get Top Results', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Top 100 SERP results for keywords',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: {
            type: 'integer',
            description: 'Required campaign ID',
          },
          device: {
            type: 'string',
            description: 'Required: Device type (desktop or mobile)',
          },
          date: {
            type: 'string',
            description: 'Specific date (YYYY-MM-DD)',
          },
          keyword_ids: {
            type: 'string',
            description: 'Optional: Specific keyword IDs',
          },
          limit: {
            type: 'integer',
            description: 'Optional: Results limit',
          },
          offset: {
            type: 'integer',
            description: 'Optional: Pagination offset',
          },
          group_id: {
            type: 'string',
            description: 'Optional: Specific group ID',
          },
        },
        required: ['campaign_id', 'device', 'date'],
      },
    };
  }

  /**
   * Get keyword AI overview tool definition
   */
  static getKeywordAiOverviewDefinition() {
    return {
      name: 'seomonitor_get_keyword_ai_overview',
      title: 'Get Keyword AI Overview',
      annotations: { title: 'Get Keyword AI Overview', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'AI Overview presence per keyword over time: cited links, whether the brand is present, and the AI Overview rank. Only dates with an AI Overview are listed, and consecutive dates with identical data are merged into one period: sge_widget_data.<device> is a list of { from, to, days, links, brand_presence, brand_presence_any, rank } entries. days is the number of AI Overview dates in the period; sum days to count AI Overview days (dates missing between periods had no AI Overview).',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: {
            type: 'integer',
            description: 'Required campaign ID',
          },
          start_date: {
            type: 'string',
            description: 'Start date (YYYY-MM-DD)',
          },
          end_date: {
            type: 'string',
            description: 'End date (YYYY-MM-DD)',
          },
          keyword_ids: {
            type: 'string',
            description: 'Optional: Specific keyword IDs',
          },
          group_id: {
            type: 'string',
            description: 'Optional: Specific group ID',
          },
          limit: {
            type: 'integer',
            description: 'Optional: Results limit (max 1000)',
          },
          offset: {
            type: 'integer',
            description: 'Optional: Pagination offset',
          },
          include_raw_content: {
            type: 'boolean',
            description: 'Optional: return the stored AI Overview answer for each record (sends skip_html=false). The content field is rendered HTML and dominates the payload (~90% of each record); links, brand_presence and rank are returned without it.',
          },
        },
        required: ['campaign_id', 'start_date', 'end_date'],
      },
    };
  }

  /**
   * Get ranking pages tool definition
   */
  static getRankingPagesDefinition() {
    return {
      name: 'seomonitor_get_ranking_pages',
      title: 'Get Ranking Pages',
      annotations: { title: 'Get Ranking Pages', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Landing pages currently ranking, with the keywords each page ranks for. Current snapshot only: the endpoint has no date parameters and always reflects today, so it cannot compare periods or show historical landing-page changes.',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: {
            type: 'integer',
            description: 'Required campaign ID',
          },
          keyword_ids: {
            type: 'string',
            description: 'Optional: Specific keyword IDs',
          },
          group_id: {
            type: 'string',
            description: 'Optional: Specific group ID',
          },
          limit: {
            type: 'integer',
            description: 'Optional: Results limit (max 1000)',
          },
          offset: {
            type: 'integer',
            description: 'Optional: Pagination offset',
          },
        },
        required: ['campaign_id'],
      },
    };
  }

  /**
   * Get daily group visibility tool definition
   */
  static getDailyGroupVisibilityDefinition() {
    return {
      name: 'seomonitor_get_daily_group_visibility',
      title: 'Get Daily Group Visibility',
      annotations: { title: 'Get Daily Group Visibility', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Daily visibility metrics for keyword groups',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: {
            type: 'integer',
            description: 'Required campaign ID',
          },
          start_date: {
            type: 'string',
            description: 'Start date (YYYY-MM-DD)',
          },
          end_date: {
            type: 'string',
            description: 'End date (YYYY-MM-DD)',
          },
          group_id: {
            type: 'integer',
            description: 'Optional: Specific group ID',
          },
          keyword_ids: {
            type: 'string',
            description: 'Optional: Specific keyword IDs (comma-separated)',
          },
          domain: {
            type: 'string',
            description: 'Optional: Competitor domain to calculate visibility for instead of the campaign\'s own site. Competitor visibility is computed day by day and is slow on large campaigns: request about a month per call and query competitors one at a time, not in parallel.',
          },
          feature_visibility: {
            type: 'string',
            description: 'Optional: SERP feature for visibility calculation',
          },
        },
        required: ['campaign_id', 'start_date', 'end_date'],
      },
    };
  }

  /**
   * Add keywords tool definition
   */
  static getAddKeywordsDefinition() {
    return {
      name: 'seomonitor_add_keywords',
      title: 'Add Keywords',
      annotations: { title: 'Add Keywords', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      description: 'Add new keywords to campaign',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: {
            type: 'integer',
            description: 'Required campaign ID',
          },
          keywords: {
            type: 'string',
            description: 'Keywords to add (comma-separated or newline-separated)',
          },
          group_ids: {
            type: 'string',
            description: 'Optional: Group IDs to assign keywords to (comma-separated)',
          },
        },
        required: ['campaign_id', 'keywords'],
      },
    };
  }

  /**
   * Get keyword import status tool definition
   */
  static getKeywordImportStatusDefinition() {
    return {
      name: 'seomonitor_get_keyword_import_status',
      title: 'Get Keyword Import Status',
      annotations: { title: 'Get Keyword Import Status', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: 'Check status of keyword import task',
      inputSchema: {
        type: 'object',
        properties: {
          campaign_id: {
            type: 'integer',
            description: 'Required campaign ID',
          },
          import_id: {
            type: 'integer',
            description: 'Required import task ID',
          },
        },
        required: ['campaign_id', 'import_id'],
      },
    };
  }

  /**
   * Execute get_keywords_competition tool
   */
  static async executeGetKeywordsCompetition(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id, device, start_date, end_date, competitor_domains, keyword_ids, group_id, limit, offset } = args;

    const competitorDomainsArray = competitor_domains ? competitor_domains.split(',').map((domain: string) => domain.trim()) : undefined;

    const result = await seoClient.getCompetitionData(campaign_id, {
      device,
      startDate: start_date,
      endDate: end_date,
      competitorDomains: competitorDomainsArray,
      keywordIds: keyword_ids,
      groupId: group_id,
      limit,
      offset,
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  }

  /**
   * Execute get_top_results tool
   */
  static async executeGetTopResults(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id, device, date, keyword_ids, group_id, limit, offset } = args;

    const result = await seoClient.getTopResults(campaign_id, {
      device,
      date,
      keywordIds: keyword_ids,
      groupId: group_id,
      limit,
      offset,
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  }

  /**
   * Execute get_keyword_ai_overview tool
   */
  static async executeGetKeywordAiOverview(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id, start_date, end_date, keyword_ids, group_id, limit, offset, include_raw_content } = args;

    // The API includes `content` by default (published contract); for MCP use it
    // is ~90% of every record, so suppress it unless explicitly requested. The
    // API's own include_raw_content param (untouched Google snapshot) is
    // deliberately not exposed here.
    const result = await seoClient.getKeywordAiOverview(campaign_id, {
      startDate: start_date,
      endDate: end_date,
      keywordIds: keyword_ids,
      groupId: group_id,
      limit,
      offset,
      skipHtml: include_raw_content === true ? false : true,
    });

    const collapsed = Array.isArray(result)
      ? result.map((row: any) => {
        const devices = row?.sge_widget_data;
        if (!devices || typeof devices !== 'object') return row;
        const byDevice: Record<string, any> = {};
        for (const [device, days] of Object.entries(devices)) {
          byDevice[device] = days && typeof days === 'object' && !Array.isArray(days)
            ? collapseUnchangedDays(Object.entries(days as Record<string, any>).map(([date, day]) => ({ ...day, date })))
            : days;
        }
        return { ...row, sge_widget_data: byDevice };
      })
      : result;

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(collapsed),
        },
      ],
    };
  }

  /**
   * Execute get_daily_group_visibility tool
   */
  static async executeGetDailyGroupVisibility(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id, start_date, end_date, group_id, keyword_ids, domain, feature_visibility } = args;

    const result = await seoClient.getDailyGroupVisibility(campaign_id, {
      startDate: start_date,
      endDate: end_date,
      groupId: group_id ? parseInt(group_id) : undefined,
      keywordIds: keyword_ids,
      domain,
      featureVisibility: feature_visibility,
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  }

  /**
   * Execute add_keywords tool
   */
  static async executeAddKeywords(args: any, seoClient: SEOMonitorClient) {
    if (process.env.MCP_ENABLE_WRITE_TOOLS !== 'true') {
      throw new Error('seomonitor_add_keywords is disabled on this server (read-only beta surface)');
    }
    const { campaign_id, keywords, group_ids } = args;

    const result = await seoClient.addKeywords(campaign_id, keywords, {
      groupIds: group_ids,
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  }

  /**
   * Execute get_keyword_import_status tool
   */
  static async executeGetKeywordImportStatus(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id, import_id } = args;

    const result = await seoClient.getKeywordImportStatus(campaign_id, import_id);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  }

  /**
   * Execute get_serp_feature_presence tool
   */
  static async executeGetSerpFeaturePresence(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id, start_date, end_date, keyword_ids, group_id, limit, offset } = args;

    const result = await seoClient.getSerpFeaturePresence(campaign_id, {
      startDate: start_date,
      endDate: end_date,
      keywordIds: keyword_ids,
      groupId: group_id,
      limit,
      offset,
    });

    const collapsed = Array.isArray(result)
      ? result.map((row: any) => Array.isArray(row?.serp_data)
        ? { ...row, serp_data: collapseUnchangedDays(row.serp_data) }
        : row)
      : result;

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(collapsed),
        },
      ],
    };
  }

  /**
   * Execute get_ranking_pages tool
   */
  static async executeGetRankingPages(args: any, seoClient: SEOMonitorClient) {
    const { campaign_id, keyword_ids, group_id, limit, offset } = args;

    const result = await seoClient.getRankingPages(campaign_id, {
      keywordIds: keyword_ids,
      groupId: group_id,
      limit,
      offset,
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  }

  /**
   * Get all tool definitions for this category
   */
  static getAllDefinitions() {
    // Write tools are off by default: the public beta surface is read-only
    // (Ship Happens consolidation decision, 2026-07). Re-enable with
    // MCP_ENABLE_WRITE_TOOLS=true.
    const writeEnabled = process.env.MCP_ENABLE_WRITE_TOOLS === 'true';
    return [
      this.getKeywordsCompetitionDefinition(),
      this.getSerpFeaturePresenceDefinition(),
      this.getTopResultsDefinition(),
      this.getKeywordAiOverviewDefinition(),
      this.getRankingPagesDefinition(),
      this.getDailyGroupVisibilityDefinition(),
      ...(writeEnabled ? [this.getAddKeywordsDefinition()] : []),
      this.getKeywordImportStatusDefinition(),
    ];
  }

  /**
   * Execute tool based on name
   */
  static async execute(toolName: string, args: any, seoClient: SEOMonitorClient) {
    switch (toolName) {
      case 'seomonitor_get_keywords_competition':
        return this.executeGetKeywordsCompetition(args, seoClient);
      case 'seomonitor_get_top_results':
        return this.executeGetTopResults(args, seoClient);
      case 'seomonitor_get_keyword_ai_overview':
        return this.executeGetKeywordAiOverview(args, seoClient);
      case 'seomonitor_get_daily_group_visibility':
        return this.executeGetDailyGroupVisibility(args, seoClient);
      case 'seomonitor_add_keywords':
        return this.executeAddKeywords(args, seoClient);
      case 'seomonitor_get_keyword_import_status':
        return this.executeGetKeywordImportStatus(args, seoClient);
      case 'seomonitor_get_serp_feature_presence':
        return this.executeGetSerpFeaturePresence(args, seoClient);
      case 'seomonitor_get_ranking_pages':
        return this.executeGetRankingPages(args, seoClient);
      default:
        throw new Error(`Unknown advanced rank tracking tool: ${toolName}`);
    }
  }
}