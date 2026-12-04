import { NextResponse } from 'next/server';

const GEMINI_LIVE_MODEL = 'models/gemini-3.5-transcribe-live';

/**
 * Mints a short-lived ephemeral token for browser-to-Gemini Live API WebSocket streaming.
 * Uses the server-side GEMINI_API_KEY so the API key is never exposed to clients.
 */
export async function POST() {
  const apiKey = process.env.GEMINI_API_KEY;
  const isRealKey = apiKey && !apiKey.includes('placeholder') && apiKey.length > 15;

  if (!isRealKey) {
    return NextResponse.json(
      {
        success: false,
        error: {
          code: 'GEMINI_NOT_CONFIGURED',
          message: 'GEMINI_API_KEY is missing or placeholder.',
        },
      },
      { status: 400 }
    );
  }

  try {
    const now = Date.now();
    const expireTime = new Date(now + 30 * 60 * 1000).toISOString();
    const newSessionExpireTime = new Date(now + 2 * 60 * 1000).toISOString();

    const response = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/auth_tokens',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          uses: 1,
          expireTime,
          newSessionExpireTime,
          bidiGenerateContentSetup: {
            model: GEMINI_LIVE_MODEL,
            generationConfig: {
              responseModalities: ['TEXT'],
            },
            inputAudioTranscription: {},
          },
        }),
        signal: AbortSignal.timeout(10000),
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      console.warn('[GEMINI_LIVE_TOKEN] Token creation failed:', response.status, errorText);
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'GEMINI_TOKEN_FAILED',
            message: `Gemini ephemeral token request failed (${response.status}).`,
            details: errorText,
          },
        },
        { status: response.status }
      );
    }

    const data = await response.json();
    if (!data?.name) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'INVALID_TOKEN_RESPONSE',
            message: 'Gemini did not return an ephemeral token name.',
          },
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      data: {
        token: data.name as string,
        model: GEMINI_LIVE_MODEL,
        expiresAt: expireTime,
      },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to create Gemini Live token';
    console.error('[GEMINI_LIVE_TOKEN] Exception:', err);
    return NextResponse.json(
      {
        success: false,
        error: {
          code: 'INTERNAL_ERROR',
          message,
        },
      },
      { status: 500 }
    );
  }
}
