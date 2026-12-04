import { NextResponse, type NextRequest } from 'next/server';
import { updateMeetingStatus, getMeetingById } from '@/lib/services/meeting-store';
import { fetchRecallBotTranscript } from '@/lib/services/recall-bot';
import { finalizeRecallMeeting } from '@/lib/services/recall-sync';

export const maxDuration = 60;

export async function POST(request: NextRequest) {
  try {
    const payload = await request.json();
    const event = payload.event; // e.g. 'bot.status_change', 'transcript.done'
    const botData = payload.data?.bot;
    const metadata = botData?.metadata || {};
    const meetingId = metadata.meeting_id;

    console.log(`[RECALL_WEBHOOK] Received event: ${event}`, { meetingId, botId: botData?.id });

    if (!meetingId) {
      return NextResponse.json({ success: true, message: 'Event acknowledged (no meeting_id).' });
    }

    if (event === 'bot.status_change') {
      const code = payload.data?.status?.code;
      const subCode = payload.data?.status?.sub_code;
      if (code === 'in_call_recording' || code === 'in_call_not_recording') {
        await updateMeetingStatus(meetingId, 'in_progress', botData?.id);
      } else if (
        code === 'fatal' ||
        code === 'analysis_failed' ||
        (code === 'call_ended' &&
          (subCode === 'timeout_exceeded_waiting_room' ||
            subCode === 'bot_kicked_from_waiting_room' ||
            subCode === 'cannot_join_meeting'))
      ) {
        await updateMeetingStatus(
          meetingId,
          'failed',
          botData?.id,
          `Bot ended (${subCode || code}) before recording.`
        );
      } else if ((code === 'done' || code === 'recording_done') && botData?.id) {
        const meeting = await getMeetingById(meetingId);
        if (meeting && meeting.status !== 'summarized' && meeting.status !== 'transcribed') {
          const transcript = await fetchRecallBotTranscript(botData.id);
          if (transcript && (transcript.raw_text.length > 0 || transcript.isEmptyDone)) {
            await finalizeRecallMeeting({
              meeting,
              botId: botData.id,
              rawText: transcript.raw_text,
              speakers: transcript.speakers,
              durationSeconds: transcript.duration_seconds,
              isEmptyDone: transcript.isEmptyDone,
              subCode,
            });
          }
        }
      }
    } else if (event === 'transcript.done' || event === 'bot.transcription') {
      // Ingest the completed transcript payload
      const transcriptWords = payload.data?.transcript || [];
      let fullText = '';
      const speakerSet = new Set<string>();

      if (Array.isArray(transcriptWords)) {
        for (const item of transcriptWords) {
          const speaker = item.speaker || 'Speaker';
          speakerSet.add(speaker);
          const words = item.words?.map((w: { text: string }) => w.text).join(' ') || item.text || '';
          fullText += `${speaker}: ${words}\n`;
        }
      } else if (typeof payload.data?.raw_text === 'string') {
        fullText = payload.data.raw_text;
      }

      if (fullText.length > 0) {
        const meeting = await getMeetingById(meetingId);
        if (meeting && meeting.status !== 'summarized') {
          await finalizeRecallMeeting({
            meeting,
            botId: botData?.id || meeting.recall_bot_id || 'recall-webhook',
            rawText: fullText,
            speakers: Array.from(speakerSet),
            durationSeconds: payload.data?.duration || 0,
          });
        }
      }
    }

    return NextResponse.json({ success: true, event });
  } catch (error: unknown) {
    console.error('[RECALL_WEBHOOK_ERROR]', error);
    const msg = error instanceof Error ? error.message : 'Webhook processing error';
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
