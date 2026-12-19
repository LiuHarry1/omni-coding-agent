# Image generation

`GenerateImage` is disabled unless `models.vision` specifies a `provider`,
`baseURL` and `model`. Add `vision` alongside `large`, `medium` and `small`
in `.ai-agent/settings.json`. For example, with a local Images API proxy:

```json
{
  "models": {
    "vision": {
      "provider": "openai-compatible",
      "baseURL": "http://localhost:4141/v1",
      "model": "gpt-image-2.5-flare"
    }
  }
}
```

Set `enabled: false` inside `models.vision` to keep the profile but turn off
the tool. Optional fields are `apiKey`, `quality` (default `medium`), `size`
(default `1024x1024`) and `timeout` (default `200000` ms). Chat models and
their boolean `vision` input flags never supply a generation provider or key.

The provider is configured only in files. There is no setup step in the chat
UI. The next interactive Agent turn picks up changes to `models.vision`.

## Using images

- Ask for an image, e.g. “Create a transparent square PNG of an amber wing.”
  The card shows elapsed time, model, size, and quality. **Cancel turn** stops
  the current turn. A provider may still bill a request already in progress.
- **Edit** and **Use as reference** add the original image to a draft.
  **Regenerate** prepares a draft with the previous prompt and settings.
  Review and send the draft to start a new request. Each call returns one PNG;
  the client does not automatically retry image requests.
- Click the thumbnail to inspect the original, copy or download it, or use
  **Save to project** to copy it into the current project root. Saving checks
  the session's workspace and uses the normal upload naming rules.
- Images stay in the session unless they are needed in the project. When you
  ask for one to be used in the project, e.g. “a hero image for the site,” the
  agent passes a project-relative PNG `output_path` such as
  `public/images/hero.png`. It needs write permission, creates missing
  folders, refuses to overwrite, and checks the path before the billed
  request. This works for local, SSH and cloud workspaces. If the copy fails
  after generation, the original stays in chat and is not regenerated.

## Provider and storage

`GenerateImage` posts JSON to `/images/generations` or multipart data to
`/images/edits` with one `image` or two ordered `image[]` parts. References
must be readable workspace images or uploads in the current session. The
provider receives the prompt and any reference images. Input images are
converted to PNG; each PNG must fit within 10 MiB. The provider must return
PNG bytes in `data[0].b64_json`. Supported sizes are `1024x1024`, `1280x720`
and `1536x1024`. Transparent backgrounds depend on provider support.

Originals and previews live in `{agentHome}/.ai-agent/uploads/{sessionId}/`.
History stores references and generation details, not base64 image payloads.
Vision-capable chat models receive a preview; text-only models get a reference
they can use for later edits.

Desktop uses the project's `models.vision` only when there is no user profile
in `~/.ai-agent/settings.json`. A user profile, including an explicit opt-out,
takes precedence as a whole. Keep credentials in user settings, not in source
control. Cloud and SSO ignore project providers and require an administrator
to set `models.vision.baseURL` in managed settings to an endpoint reachable from
the agent service. `localhost` there is not the user's desktop. Managed fields
are read-only. Use HTTPS for non-local endpoints.
