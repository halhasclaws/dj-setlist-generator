import { ImageResponse } from "next/og";

import { manrope500Base64, manrope800Base64, spaceMono700Base64 } from "./font-data";
import { type SocialCardContent, socialCardTitleSize, truncateText } from "./content";

export const SOCIAL_CARD_SIZE = { width: 1200, height: 630 } as const;
export const SOCIAL_CARD_CONTENT_TYPE = "image/png";

const COLORS = {
  accent: "#D8FF5A",
  green: "#6FFFA4",
  yellow: "#FFD166",
  grey: "#7B7B7B",
  ink: "#0A0A0A",
  panel: "#111111",
  line: "#262626",
  text: "#FFFFFF",
  muted: "#B5B5B5",
  label: "#D8D8D8",
} as const;

const IMAGE_FETCH_TIMEOUT_MS = 4000;
const IMAGE_MAX_BYTES = 6 * 1024 * 1024;

const fontBuffer = (base64: string) => {
  const bytes = Buffer.from(base64, "base64");
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

type SocialCardFonts = NonNullable<ConstructorParameters<typeof ImageResponse>[1]>["fonts"];

let fontCache: SocialCardFonts;

const getFonts = () => {
  fontCache ??= [
    { name: "Manrope", data: fontBuffer(manrope500Base64), weight: 500, style: "normal" },
    { name: "Manrope", data: fontBuffer(manrope800Base64), weight: 800, style: "normal" },
    { name: "Space Mono", data: fontBuffer(spaceMono700Base64), weight: 700, style: "normal" },
  ];
  return fontCache;
};

const sniffImageType = (bytes: Uint8Array) => {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  return null;
};

export type SocialCardImage = {
  dataUrl: string;
  /** A 4:3 YouTube thumbnail with black bars above and below its 16:9 frame. */
  letterboxed: boolean;
};

const YOUTUBE_THUMBNAIL_HOSTS = new Set(["img.youtube.com", "i.ytimg.com", "i1.ytimg.com", "i2.ytimg.com", "i3.ytimg.com", "i4.ytimg.com"]);
const YOUTUBE_THUMBNAIL_PATH = /^\/vi(?:_webp)?\/([\w-]{6,})\/[\w-]+\.(?:jpg|webp)$/;

/**
 * Images to try for a card, best first. YouTube's usual hqdefault/sddefault thumbnails are
 * 4:3 with black bars, so try the bar-free 1280x720 maxresdefault first and crop the bars
 * off the others.
 */
export const socialCardImageCandidates = (imageUrl: string) => {
  try {
    const url = new URL(imageUrl);
    const match = url.pathname.match(YOUTUBE_THUMBNAIL_PATH);
    if (YOUTUBE_THUMBNAIL_HOSTS.has(url.hostname) && match) {
      const base = `https://i.ytimg.com/vi/${match[1]}`;
      return [
        { url: `${base}/maxresdefault.jpg`, letterboxed: false },
        { url: `${base}/hqdefault.jpg`, letterboxed: true },
      ];
    }
  } catch {
    return [];
  }

  return [{ url: imageUrl, letterboxed: false }];
};

const fetchImageDataUrl = async (imageUrl: string) => {
  let url: URL;
  try {
    url = new URL(imageUrl);
  } catch {
    return null;
  }

  if (url.protocol !== "https:") {
    return null;
  }

  try {
    const response = await fetch(url, {
      headers: { accept: "image/jpeg,image/png,image/gif;q=0.9,*/*;q=0.1" },
      signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      return null;
    }

    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > IMAGE_MAX_BYTES) {
      return null;
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > IMAGE_MAX_BYTES) {
      return null;
    }

    const type = sniffImageType(bytes);
    if (!type) {
      return null;
    }

    return `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
  } catch {
    return null;
  }
};

/**
 * Downloads a set's or artist's artwork for the card. Returns null for anything the renderer
 * can't draw (WebP, SVG, errors, slow or huge files), so the card shows the SS mark instead
 * of failing.
 */
export const fetchSocialCardImage = async (
  imageUrl: string | null,
): Promise<SocialCardImage | null> => {
  if (!imageUrl) {
    return null;
  }

  for (const candidate of socialCardImageCandidates(imageUrl)) {
    const dataUrl = await fetchImageDataUrl(candidate.url);
    if (dataUrl) {
      return { dataUrl, letterboxed: candidate.letterboxed };
    }
  }

  return null;
};

const LogoMark = ({ size }: { size: number }) => {
  const scale = size / 512;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        width: size,
        height: size,
        background: COLORS.panel,
        border: `${Math.max(2, Math.round(4 * scale))}px solid #2C2C2C`,
        padding: Math.round(64 * scale),
        justifyContent: "center",
      }}
    >
      <div
        style={{
          display: "flex",
          fontFamily: "Manrope",
          fontWeight: 800,
          fontSize: Math.round(190 * scale),
          letterSpacing: Math.round(-14 * scale),
          lineHeight: 1,
          color: COLORS.text,
        }}
      >
        SS
      </div>
      <div
        style={{
          display: "flex",
          width: Math.round(250 * scale),
          height: Math.max(4, Math.round(18 * scale)),
          background: COLORS.accent,
          marginTop: Math.round(22 * scale),
        }}
      />
      <div style={{ display: "flex", marginTop: Math.round(26 * scale) }}>
        {[
          { width: 126, color: COLORS.green },
          { width: 54, color: COLORS.yellow },
          { width: 40, color: COLORS.grey },
        ].map((bar) => (
          <div
            key={bar.color}
            style={{
              display: "flex",
              width: Math.round(bar.width * scale),
              height: Math.max(3, Math.round(12 * scale)),
              background: bar.color,
              marginRight: Math.round(10 * scale),
            }}
          />
        ))}
      </div>
    </div>
  );
};

/** Renders the 1200x630 PNG link-preview card for a set, an artist or the site. */
export const renderSocialCard = (content: SocialCardContent, image: SocialCardImage | null) => {
  const imageDataUrl = image?.dataUrl ?? null;
  // A 4:3 frame holding 16:9 video: scale it up so the 16:9 part fills the height
  // (2% extra hides the dark edge JPEG leaves where the bars meet the picture).
  const imageHeight = image?.letterboxed ? Math.round(((630 * 4) / 3) * 1.02) : 630;
  const imageWidth = image?.letterboxed ? Math.round((imageHeight * 4) / 3) : 630;
  const title = truncateText(content.title, 110);
  const subtitle = content.subtitle ? truncateText(content.subtitle, 70) : null;
  const titleSize = socialCardTitleSize(title);

  return new ImageResponse(
    (
      <div
        style={{
          display: "flex",
          width: "100%",
          height: "100%",
          background: COLORS.ink,
          fontFamily: "Manrope",
        }}
      >
        <div
          style={{
            display: "flex",
            position: "relative",
            width: 630,
            height: 630,
            alignItems: "center",
            justifyContent: "center",
            background: COLORS.panel,
            overflow: "hidden",
          }}
        >
          {imageDataUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              alt=""
              src={imageDataUrl}
              width={imageWidth}
              height={imageHeight}
              style={{
                position: "absolute",
                left: (630 - imageWidth) / 2,
                top: (630 - imageHeight) / 2,
                width: imageWidth,
                height: imageHeight,
                objectFit: "cover",
              }}
            />
          ) : (
            <LogoMark size={360} />
          )}
          <div
            style={{
              display: "flex",
              position: "absolute",
              top: 0,
              right: 0,
              width: 120,
              height: 630,
              backgroundImage: `linear-gradient(90deg, rgba(10,10,10,0) 0%, ${COLORS.ink} 100%)`,
            }}
          />
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            width: 570,
            height: 630,
            padding: "52px 56px 52px 36px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center" }}>
            {imageDataUrl ? (
              <div style={{ display: "flex", marginRight: 16 }}>
                <LogoMark size={44} />
              </div>
            ) : null}
            <div
              style={{
                display: "flex",
                fontFamily: "Space Mono",
                fontWeight: 700,
                fontSize: 18,
                letterSpacing: 3,
                color: COLORS.label,
              }}
            >
              SET SIGNAL ARCHIVE
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column" }}>
            <div
              style={{
                display: "flex",
                fontFamily: "Space Mono",
                fontWeight: 700,
                fontSize: 18,
                letterSpacing: 3,
                color: COLORS.accent,
                marginBottom: 18,
              }}
            >
              {content.kicker.toUpperCase()}
            </div>
            <div
              style={{
                display: "block",
                fontWeight: 800,
                fontSize: titleSize,
                lineHeight: 1.08,
                letterSpacing: -1,
                color: COLORS.text,
                lineClamp: 4,
              }}
            >
              {title}
            </div>
            {subtitle ? (
              <div
                style={{
                  display: "block",
                  fontWeight: 500,
                  fontSize: 28,
                  lineHeight: 1.25,
                  color: COLORS.muted,
                  marginTop: 20,
                  lineClamp: 2,
                }}
              >
                {subtitle}
              </div>
            ) : null}
          </div>

          <div style={{ display: "flex", flexDirection: "column" }}>
            <div style={{ display: "flex", marginBottom: 18 }}>
              {[
                { width: 120, color: COLORS.accent },
                { width: 64, color: COLORS.green },
                { width: 32, color: COLORS.yellow },
                { width: 20, color: COLORS.grey },
              ].map((bar) => (
                <div
                  key={bar.color}
                  style={{
                    display: "flex",
                    width: bar.width,
                    height: 6,
                    background: bar.color,
                    marginRight: 8,
                  }}
                />
              ))}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap" }}>
              {content.chips.map((chip) => (
                <div
                  key={chip}
                  style={{
                    display: "flex",
                    fontFamily: "Space Mono",
                    fontWeight: 700,
                    fontSize: 20,
                    letterSpacing: 1,
                    color: COLORS.text,
                    border: `2px solid ${COLORS.line}`,
                    background: COLORS.panel,
                    padding: "8px 14px",
                    marginRight: 12,
                  }}
                >
                  {chip.toUpperCase()}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    ),
    {
      ...SOCIAL_CARD_SIZE,
      fonts: getFonts(),
    },
  );
};
