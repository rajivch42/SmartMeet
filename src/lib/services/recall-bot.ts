// Recall.ai Meeting Bot Service
import { Transcript } from '@/types/database';
import { getPublicAppUrl } from '@/lib/utils/app-url';

export interface DispatchBotParams {
  meetingUrl: string;
  botName?: string;
  meetingId?: string;
}

export interface RecallBotResponse {
  botId: string;
  status: string;
  meetingUrl: string;
  isRealBot?: boolean;
}

export function isRecallDemoMode(): boolean {
  const apiKey = process.env.RECALL_AI_API_KEY;
  return !apiKey || apiKey === 'placeholder-recall-key' || apiKey.includes('placeholder') || apiKey.length < 10;
}

export function extractRecallBotStatus(botData: Record<string, unknown> | null): {
  code: string | undefined;
  subCode: string | null;
} {
  if (!botData) return { code: undefined, subCode: null };

  const statusChanges = Array.isArray(botData.status_changes)
    ? (botData.status_changes as Array<Record<string, unknown>>)
    : [];
  if (statusChanges.length > 0) {
    const latest = statusChanges[statusChanges.length - 1];
    const code = typeof latest?.code === 'string' ? latest.code : undefined;
    const subCode = typeof latest?.sub_code === 'string' ? latest.sub_code : null;
    if (code) return { code, subCode };
  }

  const directStatus = botData.status as Record<string, unknown> | undefined;
  return {
    code: typeof directStatus?.code === 'string' ? directStatus.code : undefined,
    subCode: typeof directStatus?.sub_code === 'string' ? directStatus.sub_code : null,
  };
}

/**
 * Dispatches a Recall.ai bot to join a Google Meet room.
 * Validates webhook URLs to prevent 403 request_blocked on localhost.
 */
export async function dispatchRecallBot({
  meetingUrl,
  botName = 'AutoSync AI Assistant',
  meetingId,
}: DispatchBotParams): Promise<RecallBotResponse> {
  const apiKey = process.env.RECALL_AI_API_KEY;
  const isDemo = isRecallDemoMode();

  if (isDemo) {
    console.log(`[RECALL_BOT_DEMO] Dispatching simulated bot to ${meetingUrl}...`);
    const botId = `recall-bot-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`;
    return {
      botId,
      status: 'bot_dispatched',
      meetingUrl,
      isRealBot: false,
    };
  }

  try {
    const appUrl = getPublicAppUrl();
    const isLocalhost = appUrl.includes('localhost') || appUrl.includes('127.0.0.1');
    const isValidPublicHttps = appUrl.startsWith('https://') && !isLocalhost;
    
    // Recall.ai security rule: Never send localhost in payload, or Recall will return 403 request_blocked!
    const webhookUrl = isValidPublicHttps ? `${appUrl.replace(/\/$/, '')}/api/webhooks/recall` : undefined;

    const region = process.env.RECALL_AI_REGION;
    const apiUrl = region && region !== 'us-east-1'
      ? `https://${region}.recall.ai/api/v1/bot/`
      : 'https://api.recall.ai/api/v1/bot/';

    const payload: Record<string, unknown> = {
      meeting_url: meetingUrl,
      bot_name: botName,
      ...(meetingId ? { metadata: { meeting_id: meetingId } } : {}),
      recording_config: {
        transcript: {
          provider: {
            meeting_captions: {},
          },
        },
      },
    };

    if (webhookUrl) {
      payload.webhook_url = webhookUrl;
    }

    console.log(`[RECALL_BOT] Calling Recall API (${apiUrl}) for meeting ${meetingUrl}...`, {
      hasWebhook: !!webhookUrl,
      region,
    });

    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Token ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[RECALL_BOT] API returned error ${response.status}:`, errText);
      let readableError = errText;
      try {
        const parsedErr = JSON.parse(errText);
        readableError =
          parsedErr?.detail ||
          parsedErr?.meeting_url?.[0] ||
          parsedErr?.message ||
          errText;
      } catch {}
      throw new Error(`Recall.ai (${response.status}): ${readableError}`);
    }

    const data = await response.json();
    console.log(`[RECALL_BOT] Bot created successfully! ID: ${data.id}`);
    const latestStatus = extractRecallBotStatus(data);

    return {
      botId: data.id,
      status: latestStatus.code || 'bot_dispatched',
      meetingUrl,
      isRealBot: true,
    };
  } catch (error) {
    console.error('[RECALL_BOT] Exception dispatching bot:', error);
    throw error;
  }
}

/**
 * Fetches real bot details and status directly from Recall.ai API.
 */
export async function getRecallBotDetails(botId: string): Promise<Record<string, unknown> | null> {
  const apiKey = process.env.RECALL_AI_API_KEY;
  if (!apiKey || isRecallDemoMode() || botId.startsWith('recall-bot-')) {
    return null;
  }

  const region = process.env.RECALL_AI_REGION;
  const baseUrl = region && region !== 'us-east-1'
    ? `https://${region}.recall.ai/api/v1`
    : 'https://api.recall.ai/api/v1';

  try {
    const response = await fetch(`${baseUrl}/bot/${botId}/`, {
      headers: {
        Authorization: `Token ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) return null;
    return await response.json();
  } catch (err) {
    console.error(`[RECALL_BOT] Error fetching bot details for ${botId}:`, err);
    return null;
  }
}

/**
 * Fetches the real diarized transcript from Recall.ai for a finished bot session.
 * Automatically initiates async transcription if not yet started, and downloads the result.
 */
export async function fetchRecallBotTranscript(botId: string): Promise<{
  raw_text: string;
  speakers: string[];
  duration_seconds: number;
  isEmptyDone?: boolean;
} | null> {
  const apiKey = process.env.RECALL_AI_API_KEY;
  if (!apiKey || isRecallDemoMode() || botId.startsWith('recall-bot-')) {
    return null;
  }

  const region = process.env.RECALL_AI_REGION;
  const baseUrl = region && region !== 'us-east-1'
    ? `https://${region}.recall.ai/api/v1`
    : 'https://api.recall.ai/api/v1';

  try {
    // 1. Inspect bot details and recordings directly (v1 bot object holds status_changes + recordings)
    const botData = await getRecallBotDetails(botId);
    if (!botData) return null;

    // Check inline bot transcript if provided
    if (Array.isArray(botData.transcript) && botData.transcript.length > 0) {
      return parseRecallTranscript(botData.transcript as Record<string, unknown>[]);
    }

    const recordings = Array.isArray(botData.recordings) ? (botData.recordings as Record<string, unknown>[]) : [];
    for (const rec of recordings) {
      const recId = rec.id as string;
      if (!recId) continue;

      const startedAt = typeof rec.started_at === 'string' ? new Date(rec.started_at).getTime() : 0;
      const completedAt = typeof rec.completed_at === 'string' ? new Date(rec.completed_at).getTime() : 0;
      const approxDuration =
        startedAt && completedAt && completedAt > startedAt
          ? Math.max(1, Math.round((completedAt - startedAt) / 1000))
          : 0;

      // Check media shortcuts transcript
      const shortcuts = rec.media_shortcuts as Record<string, unknown> | undefined;
      const msTranscript = shortcuts?.transcript as Record<string, unknown> | undefined;
      const msStatusCode = (msTranscript?.status as Record<string, unknown> | undefined)?.code as string | undefined;
      const msDlUrl = (msTranscript?.data as Record<string, unknown> | undefined)?.download_url as string | undefined;

      if (msDlUrl) {
        const dlRes = await fetch(msDlUrl);
        if (dlRes.ok) {
          const tData = await dlRes.json();
          if (Array.isArray(tData)) {
            if (tData.length > 0) {
              return parseRecallTranscript(tData);
            }
            if (msStatusCode === 'done') {
              return { raw_text: '', speakers: [], duration_seconds: approxDuration, isEmptyDone: true };
            }
          }
        }
      }

      if (msStatusCode === 'failed') {
        return { raw_text: '', speakers: [], duration_seconds: approxDuration, isEmptyDone: true };
      }

      if (msStatusCode === 'processing' || msStatusCode === 'in_progress') {
        return null;
      }

      // Check existing transcript jobs for this recording
      let hasExistingJob = Boolean(msTranscript);
      try {
        const jobsRes = await fetch(`${baseUrl}/transcript/?recording_id=${recId}`, {
          headers: {
            Authorization: `Token ${apiKey}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(10000),
        });

        if (jobsRes.ok) {
          const jobsData = await jobsRes.json();
          const results = Array.isArray(jobsData?.results) ? (jobsData.results as Record<string, unknown>[]) : [];
          if (results.length > 0) hasExistingJob = true;

          for (const job of results) {
            const statusCode = (job?.status as Record<string, unknown> | undefined)?.code;
            const dlUrl = (job?.data as Record<string, unknown> | undefined)?.download_url as string | undefined;
            if (statusCode === 'done' && dlUrl) {
              const dlRes = await fetch(dlUrl);
              if (dlRes.ok) {
                const tData = await dlRes.json();
                if (Array.isArray(tData)) {
                  if (tData.length > 0) {
                    return parseRecallTranscript(tData);
                  }
                  return { raw_text: '', speakers: [], duration_seconds: approxDuration, isEmptyDone: true };
                }
              }
            }
            if (statusCode === 'processing' || statusCode === 'in_progress') {
              return null;
            }
          }
        }
      } catch (err) {
        console.warn(`[RECALL_BOT] Warning querying transcript jobs for ${recId}:`, err);
      }

      // If recording is completed and no transcript job exists yet, trigger async transcription once
      const recStatus = (rec.status as Record<string, unknown> | undefined)?.code;
      if (recStatus === 'done' && !hasExistingJob) {
        console.log(`[RECALL_BOT] Triggering async transcription job for recording ${recId}...`);
        try {
          const createRes = await fetch(`${baseUrl}/recording/${recId}/create_transcript/`, {
            method: 'POST',
            headers: {
              Authorization: `Token ${apiKey}`,
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              provider: {
                recallai_async: {
                  language_code: 'auto',
                },
              },
            }),
          });

          if (createRes.ok) {
            const job = await createRes.json();
            const dlUrl = (job?.data as Record<string, unknown> | undefined)?.download_url as string | undefined;
            if (job?.status?.code === 'done' && dlUrl) {
              const dlRes = await fetch(dlUrl);
              if (dlRes.ok) {
                const tData = await dlRes.json();
                if (Array.isArray(tData) && tData.length > 0) {
                  return parseRecallTranscript(tData);
                }
              }
            }
          }
        } catch (err) {
          console.warn(`[RECALL_BOT] Error triggering async transcription for ${recId}:`, err);
        }
      }
    }

    return null;
  } catch (err) {
    console.error(`[RECALL_BOT] Error fetching transcript for ${botId}:`, err);
    return null;
  }
}

function parseRecallTranscript(transcriptData: Record<string, unknown>[]): {
  raw_text: string;
  speakers: string[];
  duration_seconds: number;
} {
  let fullText = '';
  const speakerSet = new Set<string>();
  let lastTimestamp = 0;

  for (const item of transcriptData) {
    const participant = item.participant as Record<string, unknown> | undefined;
    const speaker = (item.speaker as string) || (participant?.name as string) || 'Speaker';
    speakerSet.add(speaker);

    let sentence = '';
    if (Array.isArray(item.words)) {
      sentence = item.words
        .map((w: Record<string, unknown>) => {
          let end = 0;
          if (typeof w.end_timestamp === 'number') {
            end = w.end_timestamp;
          } else if (w.end_timestamp && typeof w.end_timestamp === 'object') {
            const rel = (w.end_timestamp as Record<string, unknown>).relative;
            if (typeof rel === 'number') end = rel;
          }
          if (end > lastTimestamp) {
            lastTimestamp = end;
          }
          return (w.text as string) || '';
        })
        .join(' ');
    } else if (typeof item.text === 'string') {
      sentence = item.text;
    } else if (typeof item.data === 'string') {
      sentence = item.data;
    }

    if (sentence.trim().length > 0) {
      const timeTag = lastTimestamp > 0 ? `[${formatTime(lastTimestamp)}] ` : '';
      fullText += `${timeTag}${speaker}: ${sentence.trim()}\n`;
    }
  }

  return {
    raw_text: fullText.trim(),
    speakers: Array.from(speakerSet),
    duration_seconds: Math.round(lastTimestamp) || 60,
  };
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60).toString().padStart(2, '0');
  const s = Math.floor(seconds % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

/**
 * Realistic seed transcript for demo fallback only when no API key is provided.
 */
export function generateDemoTranscript(meetingId: string): Partial<Transcript> {
  const rawDialogue = `[00:05] Alex Morgan: Good morning everyone. Let's kick off today's sync. We have two key topics: finalizing our database architecture choice and assigning our sprint deliverables.
[00:22] Jordan Rivera: Thanks Alex. Looking at our query patterns and transaction volume, we need ACID guarantees and strict relational consistency. We decided to adopt PostgreSQL 16 rather than MongoDB for our core transactional database.
[00:48] Alex Morgan: That makes total sense. I'll take full ownership of the database migration. Alex will finalize the schema migration script and verify foreign keys by Friday at 5:00 PM.
[01:14] Jordan Rivera: Excellent. Sarah, could you handle the API security specification and audit our OAuth endpoints?
[01:28] Sarah Chen: Absolutely. Sarah will review the API security policy and prepare the OAuth documentation by Thursday at 12:00 PM noon.
[01:45] Jordan Rivera: Fantastic. Decisions and tasks are documented. Let's wrap up and get building.
[01:58] Alex Morgan: Thanks team, meeting adjourned.`;

  return {
    meeting_id: meetingId,
    raw_text: rawDialogue,
    speakers: ['Alex Morgan', 'Jordan Rivera', 'Sarah Chen'],
    duration_seconds: 125,
  };
}
