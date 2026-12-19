import { mkdir } from 'node:fs/promises'
import { tool } from 'ai'
import { z } from 'zod'
import { GENERATE_IMAGE_TOOL_NAME } from '../../constants/tool_names.js'
import type { ImageBlockParam, ToolDefinition } from '../../core/types.js'
import { requireSessionLocation } from '../../session/paths.js'
import {
  hasImageProvider,
  type ImageGenerationConfig,
} from '../../services/image-generation/settings.js'
import { generateImage } from '../../services/image-generation/service.js'
import {
  getChatUploadsDir,
  saveChatAttachment,
  saveChatUpload,
} from '../../utils/chat-uploads.js'
import { toolResultImageBlockFromBuffer } from '../../utils/image/resize-buffer.js'
import {
  checkOutputPermission,
  prepareProjectOutput,
  projectOutputPath,
} from './project-output.js'
import { readImageReference } from './references.js'

const sizes = {
  '1:1': '1024x1024',
  '16:9': '1280x720',
  '3:2': '1536x1024',
} as const

const inputSchema = z
  .object({
    description: z
      .string()
      .trim()
      .min(1)
      .max(32000)
      .describe(
        'Describe the subject, layout, colors, exact lettering and constraints. For edits specify what to change and what to preserve.',
      ),
    filename: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[^/\\:*?"<>|\p{Cc}]+$/u, 'Use a filename, not a path.')
      .optional()
      .describe('Suggested PNG filename, without directories.'),
    output_path: projectOutputPath
      .optional()
      .describe(
        'Optional new project-relative PNG path, e.g. assets/hero.png. Creates directories, never overwrites, and overrides filename.',
      ),
    reference_image_paths: z
      .array(z.string().trim().min(1).max(2048))
      .max(2)
      .optional()
      .describe(
        'One or two image references: use the exact /sessions/.../uploads/... URL from a prior result or attachment, or an image in this workspace. No remote URLs.',
      ),
    aspect_ratio: z.enum(['1:1', '16:9', '3:2']).optional(),
    quality: z.enum(['low', 'medium', 'high']).optional(),
    background: z.enum(['opaque', 'transparent']).optional(),
  })
  .strict()

// The model sees a small preview; the transcript, hooks and UI get refs only.
const outputSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  projectKey: z.string(),
  environmentId: z.string(),
  createdAt: z.number(),
  url: z.string(),
  thumbnailUrl: z.string(),
  filename: z.string(),
  projectPath: z.string().optional(),
  saveError: z.string().optional(),
  model: z.string(),
  width: z.number(),
  height: z.number(),
  quality: z.string(),
  background: z.string(),
  description: z.string(),
  references: z.array(z.string()),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      total_tokens: z.number().optional(),
    })
    .optional(),
})
type ImageResult = z.infer<typeof outputSchema> & { preview?: ImageBlockParam }

export function createGenerateImageTool(
  config: ImageGenerationConfig,
): ToolDefinition {
  const enabled = config.enabled && hasImageProvider(config)
  return {
    name: GENERATE_IMAGE_TOOL_NAME,
    description:
      'Generate or edit one image from a prompt and up to two references.',
    enabled,
    interruptBehavior: () => 'cancel',
    checkPermissions: checkOutputPermission,
    outputSchema,
    mapToolResultToToolResultBlockParam(output, toolUseId) {
      const image = output as ImageResult
      let text = `Created ${image.filename} (${image.width}x${image.height}, PNG). The user can see the image card.`
      if (image.projectPath) text += ` Saved to project: ${image.projectPath}.`
      if (image.saveError) text += ` ${image.saveError} Do not regenerate.`
      text += ` Chat URL (not a filesystem path): ${image.url}. For edits pass it in reference_image_paths; to add it to the project later use SaveImage, never regenerate.`
      return {
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: image.preview ? [{ type: 'text', text }, image.preview] : text,
      }
    },
    create(cwd, context) {
      return tool({
        description:
          `Generate one PNG with ${config.model}, or edit/combine reference images. ` +
          'Only use for an explicit user request to create or edit imagery. Each call is billed separately; never retry automatically. ' +
          'Use references for edits, not for unrelated new designs. No masks. ' +
          'Images appear automatically in chat. Do not embed them again. Use output_path only when the user wants a project file; SaveImage copies an existing chat image without regenerating.',
        inputSchema,
        execute: async (args, { abortSignal, toolCallId }) => {
          const sessionId = context.sessionId
          if (
            !enabled ||
            !sessionId ||
            context.agentId ||
            (context.session && context.session.permissionMode.mode !== 'agent')
          ) {
            throw new Error(
              'Image generation requires an enabled, interactive Agent session.',
            )
          }
          const { projectKey } = requireSessionLocation(sessionId)
          const environmentId =
            context.session?.workspace?.environmentId ??
            context.execution?.environmentId ??
            'local'
          const references = args.reference_image_paths ?? []
          const quality = args.quality ?? config.quality
          const background = args.background ?? 'opaque'
          const size = args.aspect_ratio
            ? sizes[args.aspect_ratio]
            : config.size
          const output =
            args.output_path === undefined
              ? undefined
              : await prepareProjectOutput(args.output_path, cwd, context)
          const stem = args.filename
            ?.replace(/\.(png|jpe?g|webp)$/i, '')
            .replace(/^[. ]+|[. ]+$/g, '')
          const filename = output?.filename ?? `${stem || 'generated'}.png`
          const inputs: Buffer[] = []
          for (const ref of references) {
            abortSignal?.throwIfAborted()
            inputs.push(await readImageReference(ref, sessionId, cwd, context))
          }
          // Resolve storage before spending an inference request.
          await mkdir(getChatUploadsDir(sessionId), { recursive: true })
          abortSignal?.throwIfAborted()
          context.wire.processOutput(
            toolCallId,
            GENERATE_IMAGE_TOOL_NAME,
            `${config.model} · ${size} · ${quality}`,
          )
          const image = await generateImage(
            config,
            {
              prompt: args.description,
              references: inputs,
              size,
              quality,
              background,
            },
            abortSignal,
          ).catch((error: unknown) => {
            abortSignal?.throwIfAborted()
            const message =
              error instanceof Error ? error.message : 'Generation failed.'
            throw new Error(
              `${message} Do not retry a billed image request without user confirmation.`,
            )
          })
          const original = await saveChatAttachment(sessionId, image.buffer, {
            originalName: filename,
            mediaType: 'image/png',
          })
          const data: ImageResult = {
            id: original.fileName,
            sessionId,
            projectKey,
            environmentId,
            createdAt: Date.now(),
            url: original.url,
            thumbnailUrl: original.url,
            filename,
            model: config.model,
            width: image.width,
            height: image.height,
            quality,
            background,
            description: args.description,
            references,
            usage: image.usage,
          }
          if (output) {
            try {
              abortSignal?.throwIfAborted()
              await output.save(image.buffer)
              data.projectPath = output.projectPath
            } catch {
              // Even a lost worker acknowledgment must not replay inference.
              data.saveError = `Could not confirm the project copy at ${output.projectPath}. The original is available in chat.`
            }
          }
          try {
            const preview = await toolResultImageBlockFromBuffer(
              image.buffer,
              'image/png',
              {
                maxWidth: 640,
                maxHeight: 640,
                jpegAboveBytes: 160 * 1024,
              },
            )
            const thumbnail = await saveChatUpload(
              sessionId,
              Buffer.from(preview.source.data, 'base64'),
              preview.source.media_type,
            )
            data.thumbnailUrl = thumbnail.url
            if (context.provider?.supportsImageInput?.() !== false)
              data.preview = preview
          } catch {
            // A preview failure must not lose a paid original or trigger a repeat.
          }
          return { data }
        },
      })
    },
  }
}
