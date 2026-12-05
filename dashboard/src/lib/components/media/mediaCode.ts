import type { DashboardMediaRequest } from "@nl-types";
import { q, sh } from "$lib/utils/code";

/**
 * "Show as code" for Media: the SDK call and the CLI command for the same request. Video, PPT, avatar
 * and music are `generate({ output: { mode, <mode>: {...} } })` and `neurolink generate --outputMode`
 * with the real `--video*` / `--ppt*` / `--avatar*` / `--music*` flags (src/cli/factories/commandFactory.ts);
 * images go through `ImageGenService` (the CLI has no image-generation subcommand — a vision model's
 * `--imageOutput` is a different feature).
 */

/** `key: value` lines for the defined, non-file fields of an options object. */
function fields(options: Record<string, unknown>, skip: string[] = []): string[] {
  return Object.entries(options)
    .filter(([k, v]) => v !== undefined && v !== "" && !skip.includes(k))
    .map(([k, v]) => `${k}: ${q(v)}`);
}

export function mediaSdkCode(request: DashboardMediaRequest): string {
  const head = [`import { NeuroLink } from "@juspay/neurolink";`, ``];
  if (request.mode === "image") {
    const opts = fields(request.options);
    return [
      `import { ImageGenService } from "@juspay/neurolink";`,
      ``,
      `const images = new ImageGenService();`,
      `const result = await images.generate({`,
      `  prompt: ${q(request.prompt)},`,
      ...opts.map((f) => `  ${f},`),
      `});`,
      ``,
      `// result.base64 + result.mimeType, or result.error when the provider refused`,
      `console.log(result.success, result.model, result.generationTimeMs);`,
    ].join("\n");
  }
  if (request.mode === "video") {
    const opts = fields(request.options, ["image"]);
    const image = request.options.image?.name ?? "frame.png";
    return [
      ...head,
      `const neurolink = new NeuroLink();`,
      `const result = await neurolink.generate({`,
      `  input: { text: ${q(request.prompt)}, images: [${q(`./${image}`)}] },`,
      `  output: {`,
      `    mode: "video",`,
      `    video: { ${opts.join(", ")} },`,
      `  },`,
      `});`,
      ``,
      `// result.video: { data: Buffer, mediaType, metadata: { duration, dimensions, model } }`,
      `await writeFile("./output.mp4", result.video!.data);`,
    ].join("\n");
  }
  if (request.mode === "music") {
    const opts = fields(request.options);
    return [
      ...head,
      `const neurolink = new NeuroLink();`,
      `const result = await neurolink.generate({`,
      `  input: { text: ${q(request.prompt)} },`,
      `  output: {`,
      `    mode: "music",`,
      `    music: { prompt: ${q(request.prompt)}${opts.length ? `, ${opts.join(", ")}` : ""} },`,
      `  },`,
      `});`,
      ``,
      `// result.music: { buffer, format, size, duration, metadata: { latency, provider } }`,
      `await writeFile(\`./track.\${result.music!.format}\`, result.music!.buffer);`,
    ].join("\n");
  }
  if (request.mode === "avatar") {
    const opts = fields(request.options, ["image", "audio"]);
    const image = request.options.image?.name ?? "portrait.jpg";
    const narration = request.options.audio
      ? `audio: ${q(`./${request.options.audio.name}`)}`
      : `text: ${q(request.prompt)}`;
    return [
      ...head,
      `const neurolink = new NeuroLink();`,
      `const result = await neurolink.generate({`,
      `  input: { text: ${q(request.prompt)} },`,
      `  output: {`,
      `    mode: "avatar",`,
      `    avatar: { image: ${q(`./${image}`)}, ${narration}${opts.length ? `, ${opts.join(", ")}` : ""} },`,
      `  },`,
      `});`,
      ``,
      `// result.avatar: { buffer, format, size, duration, metadata: { latency, provider, jobId } }`,
      `await writeFile(\`./avatar.\${result.avatar!.format}\`, result.avatar!.buffer);`,
    ].join("\n");
  }
  const { provider, model, ...ppt } = request.options;
  const opts = fields(ppt);
  return [
    ...head,
    `const neurolink = new NeuroLink();`,
    `const result = await neurolink.generate({`,
    `  input: { text: ${q(request.prompt)} },`,
    ...(provider ? [`  provider: ${q(provider)},`] : []),
    ...(model ? [`  model: ${q(model)},`] : []),
    `  output: {`,
    `    mode: "ppt",`,
    `    ppt: { ${opts.join(", ")} },`,
    `  },`,
    `});`,
    ``,
    `// result.ppt: { filePath, totalSlides, provider, model, metadata: { theme, audience, tone } }`,
    `console.log(result.ppt?.filePath, result.ppt?.totalSlides);`,
  ].join("\n");
}

export function mediaCliCode(request: DashboardMediaRequest): string | undefined {
  const flag = (name: string, value: unknown): string[] =>
    value === undefined || value === "" ? [] : [`  --${name} ${sh(String(value))}`];
  switch (request.mode) {
    case "image":
      return undefined;
    case "video": {
      const o = request.options;
      return [
        `neurolink generate ${sh(request.prompt)}`,
        `  --image ${sh(`./${o.image?.name ?? "frame.png"}`)}`,
        `  --outputMode video`,
        ...flag("videoProvider", o.provider),
        ...flag("model", o.model),
        ...flag("videoResolution", o.resolution),
        ...flag("videoLength", o.length),
        ...flag("videoAspectRatio", o.aspectRatio),
        ...(o.audio === undefined ? [] : [`  --videoAudio ${o.audio ? "true" : "false"}`]),
        `  --videoOutput ./output.mp4`,
      ].join(" \\\n");
    }
    case "music": {
      const o = request.options;
      return [
        `neurolink generate ${sh(request.prompt)}`,
        `  --outputMode music`,
        ...flag("musicProvider", o.provider),
        ...flag("musicDuration", o.duration),
        ...flag("musicFormat", o.format),
        ...flag("musicGenre", o.genre),
        ...flag("musicMood", o.mood),
        ...flag("musicTempo", o.tempo),
        `  --musicOutput ./track.${o.format ?? "mp3"}`,
      ].join(" \\\n");
    }
    case "avatar": {
      const o = request.options;
      return [
        `neurolink generate ${sh(request.prompt)}`,
        `  --outputMode avatar`,
        `  --avatarImage ${sh(`./${o.image?.name ?? "portrait.jpg"}`)}`,
        ...(o.audio
          ? [`  --avatarAudio ${sh(`./${o.audio.name}`)}`]
          : [`  --avatarText ${sh(request.prompt)}`]),
        ...flag("avatarProvider", o.provider),
        ...flag("avatarVoice", o.voice),
        ...flag("avatarQuality", o.quality),
        ...flag("avatarFormat", o.format),
        `  --avatarOutput ./avatar.${o.format ?? "mp4"}`,
      ].join(" \\\n");
    }
    case "ppt": {
      const o = request.options;
      return [
        `neurolink generate ${sh(request.prompt)}`,
        `  --outputMode ppt`,
        ...flag("provider", o.provider),
        ...flag("model", o.model),
        `  --pptPages ${o.pages}`,
        ...flag("pptTheme", o.theme),
        ...flag("pptAudience", o.audience),
        ...flag("pptTone", o.tone),
        ...flag("pptAspectRatio", o.aspectRatio),
        ...(o.generateAIImages === false ? [`  --pptNoImages`] : []),
        `  --pptOutput ./deck.pptx`,
      ].join(" \\\n");
    }
  }
}
