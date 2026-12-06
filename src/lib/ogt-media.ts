/**
 * Where the One Good Thermometer film and clips are served from. In production: R2 behind
 * cdn.adrianwedd.com (upload public/ogt-media-local/* first; see scripts/one-good-thermometer/README.md).
 * For local review: PUBLIC_OGT_MEDIA_BASE=/ogt-media-local npm run dev
 */
export const OGT_MEDIA: string =
  (import.meta.env.PUBLIC_OGT_MEDIA_BASE as string | undefined) ?? 'https://cdn.adrianwedd.com/one-good-thermometer';
export const ogtMedia = (file: string) => `${OGT_MEDIA.replace(/\/$/, '')}/${file}`;
