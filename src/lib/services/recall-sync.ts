import {
  saveTranscript,
  saveSummary,
  saveActionItems,
  updateMeetingStatus,
} from '@/lib/services/meeting-store';
import { summarizeMeetingTranscript } from '@/lib/services/llm-summarizer';
import { broadcastSummaryToSlack } from '@/lib/services/slack';
import { Meeting, Summary, ActionItem } from '@/types/database';

export interface FinalizeRecallParams {
  meeting: Meeting;
  botId: string;
  rawText: string;
  speakers: string[];
  durationSeconds: number;
  isEmptyDone?: boolean;
  subCode?: string | null;
}

export interface FinalizeRecallResult {
  status: 'transcribed' | 'summarized';
  meeting: Meeting | null;
  summary?: Summary;
  actionItems?: ActionItem[];
  message: string;
}

/**
 * Persists a finished Recall transcript and, when spoken dialogue exists, runs AI summarization
 * and Slack broadcast. Used cleanly by both /api/bot/sync polling and /api/webhooks/recall.
 */
export async function finalizeRecallMeeting({
  meeting,
  botId,
  rawText,
  speakers,
  durationSeconds,
  isEmptyDone,
  subCode,
}: FinalizeRecallParams): Promise<FinalizeRecallResult> {
  if (isEmptyDone || rawText.trim().length === 0) {
    await saveTranscript({
      meeting_id: meeting.id,
      raw_text: '[Session concluded — no spoken audio was detected in the Recall recording.]',
      speakers: [],
      duration_seconds: durationSeconds,
    });
    const updated = await updateMeetingStatus(meeting.id, 'transcribed', botId);
    return {
      status: 'transcribed',
      meeting: updated,
      message: `Meeting ended cleanly (${subCode || 'no spoken dialogue detected'}).`,
    };
  }

  await saveTranscript({
    meeting_id: meeting.id,
    raw_text: rawText,
    speakers,
    duration_seconds: durationSeconds,
  });

  const transcribedMeeting = await updateMeetingStatus(meeting.id, 'transcribed', botId);

  try {
    const summaryResult = await summarizeMeetingTranscript(rawText, meeting.attendees || []);

    const savedSummary = await saveSummary({
      meeting_id: meeting.id,
      executive_summary: summaryResult.executive_summary,
      decisions: summaryResult.decisions,
      discussion_points: summaryResult.discussion_points,
      model_version: summaryResult.model_version,
    });

    const savedActionItems = await saveActionItems(
      meeting.id,
      summaryResult.action_items.map((item: any) => ({
        meeting_id: meeting.id,
        title: item.title,
        description: item.description || null,
        assignee_name: item.assignee_name || null,
        assignee_email: item.assignee_email || null,
        due_date: item.due_date || null,
        priority: (item.priority as 'low' | 'medium' | 'high') || 'medium',
        status: 'pending',
      }))
    );

    const summarizedMeeting = await updateMeetingStatus(meeting.id, 'summarized', botId);

    try {
      await broadcastSummaryToSlack(meeting, savedSummary, savedActionItems);
    } catch (slackErr) {
      console.warn('[RECALL_SYNC] Slack broadcast warning:', slackErr);
    }

    return {
      status: 'summarized',
      meeting: summarizedMeeting,
      summary: savedSummary,
      actionItems: savedActionItems,
      message: 'Real meeting transcript and AI summary loaded successfully from Recall.ai!',
    };
  } catch (sumErr) {
    console.error('[RECALL_SYNC] Error summarizing transcript:', sumErr);
    return {
      status: 'transcribed',
      meeting: transcribedMeeting || meeting,
      message: 'Real meeting transcript downloaded, summary pending.',
    };
  }
}
