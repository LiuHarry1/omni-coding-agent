import { tool } from 'ai'
import { z } from 'zod'
import { SAVE_IMAGE_TOOL_NAME } from '../../constants/tool_names.js'
import type { ToolDefinition } from '../../core/types.js'
import { userImageUpload } from '../../session/user-input.js'
import { sniffImageType } from '../../utils/image/sniff-image.js'
import {
  checkOutputPermission,
  prepareProjectOutput,
  projectOutputPath,
} from './project-output.js'
import { readImageReference } from './references.js'

const inputSchema = z
  .object({
    image_url: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .describe(
        'Exact /sessions/.../uploads/... URL of a PNG from a GenerateImage result or a user attachment in this chat.',
      ),
    output_path: projectOutputPath.describe(
      'New project-relative PNG path, e.g. assets/favicon.png. Creates directories and never overwrites.',
    ),
  })
  .strict()

const outputSchema = z.object({ url: z.string(), projectPath: z.string() })

export function createSaveImageTool(): ToolDefinition {
  return {
    name: SAVE_IMAGE_TOOL_NAME,
    description: 'Save an image from this chat into the project.',
    checkPermissions: checkOutputPermission,
    outputSchema,
    mapToolResultToToolResultBlockParam(output, toolUseId) {
      const { projectPath } = output as z.infer<typeof outputSchema>
      return {
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: `Saved to project: ${projectPath}.`,
      }
    },
    create(cwd, context) {
      return tool({
        description:
          'Copy an image already in this chat (generated or attached) into the project as a new PNG. Free, never regenerates. ' +
          'Chat image URLs are not filesystem paths: use this tool, not shell commands, to put them in the project.',
        inputSchema,
        execute: async ({ image_url, output_path }, { abortSignal }) => {
          const sessionId = context.sessionId
          if (
            !sessionId ||
            context.agentId ||
            (context.session && context.session.permissionMode.mode !== 'agent')
          ) {
            throw new Error(
              'Saving images requires an interactive Agent session.',
            )
          }
          if (!userImageUpload(image_url, sessionId))
            throw new Error('Use an image URL from this chat.')
          const bytes = await readImageReference(
            image_url,
            sessionId,
            cwd,
            context,
          )
          if (sniffImageType(bytes) !== 'image/png')
            throw new Error('Only PNG images can be saved to the project.')
          const output = await prepareProjectOutput(output_path, cwd, context)
          abortSignal?.throwIfAborted()
          await output.save(bytes)
          return { data: { url: image_url, projectPath: output.projectPath } }
        },
      })
    },
  }
}
