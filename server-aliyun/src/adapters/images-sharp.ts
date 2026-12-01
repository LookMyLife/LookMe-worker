import sharp from 'sharp';

interface TransformOptions {
  width?: number;
  height?: number;
  fit?: 'scale-down' | 'contain' | 'cover' | 'crop' | 'pad';
}

interface OutputOptions {
  format?: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/avif';
  quality?: number;
}

async function streamToBuffer(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/**
 * Local `sharp`-backed implementation of the Cloudflare Images binding subset
 * used by `worker-comic/src/render.ts`:
 *   `env.IMAGES.input(stream).transform({ width, height, fit }).output({ format, quality })` -> `.response()`
 */
export class SharpImagesAdapter {
  input(stream: ReadableStream<Uint8Array>) {
    let transformOpts: TransformOptions = {};

    const pipeline = {
      transform(opts: TransformOptions) {
        transformOpts = { ...transformOpts, ...opts };
        return pipeline;
      },
      async output(opts: OutputOptions = {}) {
        const inputBytes = await streamToBuffer(stream);
        let img = sharp(inputBytes, { failOn: 'none' }).rotate();

        if (transformOpts.width || transformOpts.height) {
          const fit = transformOpts.fit === 'cover' ? 'cover' : 'inside';
          img = img.resize({
            width: transformOpts.width,
            height: transformOpts.height,
            fit,
            withoutEnlargement: transformOpts.fit === 'scale-down' || transformOpts.fit === undefined,
          });
        }

        const format = opts.format ?? 'image/jpeg';
        const quality = opts.quality ?? 85;
        let contentType = 'image/jpeg';
        if (format === 'image/png') {
          img = img.png();
          contentType = 'image/png';
        } else if (format === 'image/webp') {
          img = img.webp({ quality });
          contentType = 'image/webp';
        } else {
          img = img.jpeg({ quality });
          contentType = 'image/jpeg';
        }

        const outBytes = await img.toBuffer();
        return {
          response() {
            return new Response(new Uint8Array(outBytes), {
              status: 200,
              headers: {
                'Content-Type': contentType,
                'Content-Length': String(outBytes.byteLength),
              },
            });
          },
        };
      },
    };

    return pipeline;
  }

  asImages(): ImagesBinding {
    return this as unknown as ImagesBinding;
  }
}
