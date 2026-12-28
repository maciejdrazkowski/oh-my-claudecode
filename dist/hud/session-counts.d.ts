/**
 * omc-lokalne: advisor calls and the session start, taken from the whole transcript.
 *
 * parseTranscript reads only the last 4 MB of a large transcript, so it cannot give either value. The first refresh of a
 * session reads the transcript from its beginning; every later one reads only the lines completed since. The position,
 * the first timestamp and the advisor block ids are saved per session, next to the other HUD state. A long scan also
 * saves them on its way.
 */
export interface SessionCounts {
    advisorCalls: number;
    /** First timestamp in file order; null while no complete line carries one. */
    firstTimestamp: string | null;
}
/**
 * Counts over the whole transcript, or null when it cannot be read. Never throws; when the state cannot be saved, the
 * next refresh scans the same bytes again.
 */
export declare function readSessionCounts(transcriptPath: string | undefined, directory: string, sessionId?: string): SessionCounts | null;
