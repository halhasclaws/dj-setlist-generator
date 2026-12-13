import type { Metadata } from "next";

import { socialPreview } from "@/lib/social-preview";

/**
 * Builds a page's title, description and link-preview tags.
 *
 * Pages with their own `opengraph-image` / `twitter-image` route (sets, artists) pass
 * `useRouteImage`, so Next fills in that per-page PNG card instead of the site-wide card.
 */
export const buildArchiveMetadata = ({
  title,
  description,
  canonicalPath,
  socialTitle,
  useRouteImage = false,
  noindex = false,
}: {
  title: string;
  description: string;
  canonicalPath?: string;
  socialTitle?: string;
  useRouteImage?: boolean;
  noindex?: boolean;
}): Metadata => {
  const previewTitle = socialTitle ?? title;
  const siteImage = {
    alt: socialPreview.imageAlt,
    height: socialPreview.imageHeight,
    url: socialPreview.imagePath,
    width: socialPreview.imageWidth,
  };

  return {
    title,
    description,
    alternates: canonicalPath
      ? {
          canonical: canonicalPath,
        }
      : undefined,
    openGraph: {
      title: previewTitle,
      description,
      siteName: socialPreview.siteName,
      type: "website",
      url: canonicalPath,
      ...(useRouteImage ? {} : { images: [siteImage] }),
    },
    twitter: {
      card: "summary_large_image",
      title: previewTitle,
      description,
      ...(useRouteImage ? {} : { images: [socialPreview.imagePath] }),
    },
    robots: noindex
      ? {
          follow: false,
          index: false,
        }
      : undefined,
  };
};
