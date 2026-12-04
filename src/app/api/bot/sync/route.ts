import { NextResponse, type NextRequest } from 'next/server';
import { getMeetingById, updateMeetingStatus } from '@/lib/services/meeting-store';
import {
  getRecallBotDetails,
  fetchRecallBotTranscript,
  extractRecallBotStatus,
} from '@/lib/services/recall-bot';
import { finalizeRecallMeeting } from '@/lib/services/recall-sync';
import { z } from 'zod';

export const maxDuration = 60;

const syncSchema = z.object({
  meeting_id: z.string().min(1, 'Meeting ID is required'),
});

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { meeting_id } = syncSchema.parse(body);

    const meeting = await getMeetingById(meeting_id);
    if (!meeting) {
      return NextResponse.json(
        { success: false, error: { code: 'NOT_FOUND', message: 'Meeting not found' } },
        { status: 404 }
      );
    }

    if (!meeting.recall_bot_id) {
      return NextResponse.json(
        { success: false, error: { code: 'NO_BOT', message: 'No Recall.ai bot has been dispatched for this meeting.' } },
        { status: 400 }
      );
    }

    // Query Recall.ai for current bot status (Recall v1 stores latest status in status_changes[])
    const botDetails = await getRecallBotDetails(meeting.recall_bot_id);
    const { code: statusCode, subCode } = extractRecallBotStatus(botDetails);

    // Check if transcript is ready
    const realTranscript = await fetchRecallBotTranscript(meeting.recall_bot_id);

    if (realTranscript && (realTranscript.raw_text.length > 0 || realTranscript.isEmptyDone)) {
      const result = await finalizeRecallMeeting({
        meeting,
        botId: meeting.recall_bot_id,
        rawText: realTranscript.raw_text,
        speakers: realTranscript.speakers,
        durationSeconds: realTranscript.duration_seconds,
        isEmptyDone: realTranscript.isEmptyDone,
        subCode,
      });

      return NextResponse.json({
        success: true,
        data: {
          status: result.status,
          bot_status: statusCode || 'done',
          meeting: result.meeting,
          summary: result.summary,
          action_items: result.actionItems,
          transcript: realTranscript.isEmptyDone ? undefined : realTranscript,
          message: result.message,
        },
      });
    }

    if (statusCode === 'in_call_recording' || statusCode === 'in_call_not_recording') {
      await updateMeetingStatus(meeting.id, 'in_progress', meeting.recall_bot_id);
      return NextResponse.json({
        success: true,
        data: {
          status: 'in_progress',
          bot_status: statusCode,
          message: 'Bot is currently inside the Google Meet recording audio.',
        },
      });
    }

    const recordingsList = Array.isArray(botDetails?.recordings)
      ? (botDetails.recordings as unknown[])
      : [];
    const failedWithoutRecording =
      statusCode === 'fatal' ||
      statusCode === 'analysis_failed' ||
      (statusCode === 'call_ended' && recordingsList.length === 0) ||
      (statusCode === 'done' && recordingsList.length === 0);

    if (failedWithoutRecording) {
      const reason = `Bot ended (${subCode || statusCode}) without recording audio.`;
      const failedMeeting = await updateMeetingStatus(
        meeting.id,
        'failed',
        meeting.recall_bot_id,
        reason
      );
      return NextResponse.json({
        success: true,
        data: {
          status: 'failed',
          bot_status: statusCode,
          meeting: failedMeeting,
          message: reason,
        },
      });
    }

    if (statusCode === 'call_ended' || statusCode === 'recording_done' || statusCode === 'done') {
      return NextResponse.json({
        success: true,
        data: {
          status: meeting.status,
          bot_status: statusCode,
          message: 'Call ended. Waiting for Recall.ai transcript generation to finish...',
        },
      });
    }

    return NextResponse.json({
      success: true,
      data: {
        status: meeting.status,
        bot_status: statusCode || 'processing',
        message: 'Bot is processing or call has not concluded yet. Try again in a few moments.',
      },
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Error syncing bot status';
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
