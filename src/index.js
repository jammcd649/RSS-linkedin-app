const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const { loadConfig } = require("./config");
const { buildItemTitle, buildRssXml } = require("./rss");
const {
  createStableGuid,
  loadState,
  mergeFeedItems,
  normalizeDate,
  normalizeText,
  normalizeUrl,
  saveState
} = require("./state");
const { scrapeLinkedInPosts } = require("./scrape");

function safeNormalizeMediaUrl(rawUrl, options = {}) {
  if (!rawUrl) return null;
  const trimmed = String(rawUrl).trim();
  if (trimmed.startsWith("data:image/")) {
    return trimmed;
  }
  return normalizeUrl(trimmed, options);
}

function buildNormalizedItem(rawItem, config, scrapedAt, sortRank) {
  const text = normalizeText(rawItem.text);
  const postUrl = normalizeUrl(rawItem.postUrl);
  const attachments = Array.isArray(rawItem.attachments)
    ? rawItem.attachments
        .map((attachment) => {
          if (!attachment || typeof attachment.type !== "string") {
            return null;
          }

          return {
            type: attachment.type,
            url: safeNormalizeMediaUrl(attachment.url, { preserveSearch: true }),
            thumbnailUrl: safeNormalizeMediaUrl(attachment.thumbnailUrl, { preserveSearch: true }),
            title: normalizeText(attachment.title)
          };
        })
        .filter((attachment) => attachment && (attachment.url || attachment.thumbnailUrl))
    : [];
  const imageAttachment = attachments.find((attachment) => attachment.type === "image");
  const videoAttachment = attachments.find((attachment) => attachment.type === "video");
  const imageUrl =
    safeNormalizeMediaUrl(rawItem.imageUrl, { preserveSearch: true }) ||
    imageAttachment?.thumbnailUrl ||
    imageAttachment?.url ||
    videoAttachment?.thumbnailUrl ||
    null;
  const exactPublishedAt = normalizeDate(rawItem.publishedAt);
  const authorName = normalizeText(rawItem.authorName) || config.companyName;
  const authorUrl = normalizeUrl(rawItem.authorUrl);
  const sharedByAuthorName = normalizeText(rawItem.sharedByAuthorName);
  const sharedByAuthorUrl = normalizeUrl(rawItem.sharedByAuthorUrl);

  if (!text && !postUrl && !imageUrl && attachments.length === 0) {
    return null;
  }

  return {
    guid: createStableGuid({
      postUrl,
      text,
      imageUrl: imageUrl && imageUrl.startsWith("data:") ? null : imageUrl,
      sourceUrl: config.linkedinCompanyUrl
    }),
    title: buildItemTitle(text, config.feedTitle),
    description: text || "LinkedIn post with media.",
    link: postUrl || config.linkedinCompanyUrl,
    postUrl,
    imageUrl,
    attachments,
    authorName,
    authorUrl,
    sharedByAuthorName,
    sharedByAuthorUrl,
    publishedAt: exactPublishedAt || scrapedAt,
    usedFallbackDate: !exactPublishedAt,
    sourceUrl: config.linkedinCompanyUrl,
    scrapedAt,
    sortRank
  };
}

function guessExtension(contentType, url) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("png")) return ".png";
  if (ct.includes("webp")) return ".webp";
  if (ct.includes("gif")) return ".gif";
  if (/\.png(?:$|\?)/i.test(url)) return ".png";
  if (/\.webp(?:$|\?)/i.test(url)) return ".webp";
  if (/\.gif(?:$|\?)/i.test(url)) return ".gif";
  return ".jpg";
}

async function downloadImageLocally(remoteUrl, imagesDir, userAgent) {
  if (!remoteUrl) {
    return null;
  }

  if (remoteUrl.startsWith("data:image/")) {
    const match = remoteUrl.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
    if (!match) return null;
    const ext = match[1].includes("png") ? ".png" : ".jpg";
    const buffer = Buffer.from(match[2], "base64");
    const hash = crypto.createHash("sha1").update(buffer).digest("hex").slice(0, 16);
    const filename = `${hash}${ext}`;
    await fs.writeFile(path.join(imagesDir, filename), buffer);
    console.log(`[build] Saved captured video frame -> public/images/${filename}`);
    return `./images/${filename}`;
  }

  if (!/^https?:\/\//i.test(remoteUrl)) {
    return remoteUrl;
  }

  const hash = crypto.createHash("sha1").update(remoteUrl).digest("hex").slice(0, 16);

  try {
    const existingFiles = await fs.readdir(imagesDir).catch(() => []);
    const alreadySaved = existingFiles.find((file) => file.startsWith(hash + "."));
    if (alreadySaved) {
      return `./images/${alreadySaved}`;
    }

    const response = await fetch(remoteUrl, {
      headers: {
        "User-Agent": userAgent,
        Accept: "image/*,*/*;q=0.8"
      }
    });

    if (!response.ok) {
      console.log(`[build] Image download HTTP ${response.status} for ${remoteUrl}`);
      return remoteUrl;
    }

    const contentType = response.headers.get("content-type") || "";
    if (contentType && !contentType.toLowerCase().startsWith("image/")) {
      return remoteUrl;
    }

    const ext = guessExtension(contentType, remoteUrl);
    const filename = `${hash}${ext}`;
    const fullPath = path.join(imagesDir, filename);
    const arrayBuffer = await response.arrayBuffer();
    await fs.writeFile(fullPath, Buffer.from(arrayBuffer));
    console.log(`[build] Cached image -> public/images/${filename}`);
    return `./images/${filename}`;
  } catch (err) {
    console.log(`[build] Failed to cache image ${remoteUrl}: ${err.message}`);
    return remoteUrl;
  }
}

async function cacheItemImages(items, config) {
  const imagesDir = path.join(path.dirname(config.outputFile), "images");
  await fs.mkdir(imagesDir, { recursive: true });

  const updated = [];
  for (const item of items) {
    const localImageUrl = item.imageUrl
      ? await downloadImageLocally(item.imageUrl, imagesDir, config.userAgent)
      : null;

    const updatedAttachments = [];
    for (const att of item.attachments || []) {
      const localThumb = att.thumbnailUrl
        ? await downloadImageLocally(att.thumbnailUrl, imagesDir, config.userAgent)
        : null;
      const localUrl =
        att.type === "image" && att.url
          ? await downloadImageLocally(att.url, imagesDir, config.userAgent)
          : att.url;

      updatedAttachments.push({
        ...att,
        url: localUrl,
        thumbnailUrl: localThumb
      });
    }

    updated.push({
      ...item,
      imageUrl: localImageUrl,
      attachments: updatedAttachments
    });
  }

  return updated;
}

async function writeOutput(filePath, contents) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, contents, "utf8");
}

async function main() {
  const config = loadConfig();
  const scrapedAt = new Date().toISOString();
  const previousState = await loadState(config.stateFile);

  console.log(`[build] Source URL: ${config.linkedinCompanyUrl}`);
  console.log(`[build] Existing state items: ${previousState.items.length}`);

  const rawItems = await scrapeLinkedInPosts(config);
  const normalizedItems = rawItems
    .map((item, index) => buildNormalizedItem(item, config, scrapedAt, index))
    .filter(Boolean);

  console.log(`[build] Normalized items: ${normalizedItems.length}`);

  if (normalizedItems.length === 0) {
    throw new Error(
      "Scrape produced zero items. Refusing to overwrite public/feed.xml or data/feed.json with empty output."
    );
  }

  const mergedItems = mergeFeedItems(previousState.items, normalizedItems, config.maxItems);
  const cachedItems = await cacheItemImages(mergedItems, config);

  const nextState = {
    generatedAt: scrapedAt,
    sourceUrl: config.linkedinCompanyUrl,
    items: cachedItems
  };
  const rssXml = buildRssXml({
    title: config.feedTitle,
    link: config.linkedinCompanyUrl,
    description: config.feedDescription,
    items: cachedItems,
    generatedAt: scrapedAt
  });

  await saveState(config.stateFile, nextState);
  await writeOutput(config.outputFile, rssXml);

  console.log(`[build] Saved state to ${config.stateFile}`);
  console.log(`[build] Wrote ${cachedItems.length} items to ${config.outputFile}`);
}

main().catch((error) => {
  console.error(`[build] ${error.message}`);
  process.exitCode = 1;
});
