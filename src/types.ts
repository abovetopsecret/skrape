export type ItemType = 'lesson' | 'call' | 'post';

/** A lesson attachment: an external link, or a file uploaded to Skool (url null; download it on Skool). */
export interface Resource {
  title: string;
  url: string | null;
  fileName?: string;
  /** Skool's id for an uploaded file, used to fetch a download URL. */
  fileId?: string;
}

export interface ContentItem {
  nativeId: string;
  type: ItemType;
  title: string;
  /** Position in the whole course (0-based); stable across runs. */
  index: number;
  course: string | null;
  section: string | null;
  /** Where Skool shows it: the course's place in the classroom, the module's place in the course,
   *  and the lesson's place within that module (all 0-based). Set by sync and the course parser. */
  courseIndex?: number;
  sectionIndex?: number | null;
  position?: number;
  url: string | null;
  videoUrl: string | null;
  durationMs: number;
  hasAccess: boolean;
  publishedAt: string | null;
  bodyText: string | null;
  resources?: Resource[];
}

export type TranscriptResult =
  | { status: 'ok'; text: string; wordCount: number; provider: string; sourceUrl: string }
  | { status: 'unavailable'; reason: string; provider: string }
  | { status: 'failed'; reason: string; provider: string };

export interface Fetcher {
  getPage(url: string): Promise<string>;
}
