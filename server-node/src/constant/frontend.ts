/**
 * The frontend build location, from the `//go:embed web/dist` directives in
 * `main.go`.
 *
 * The Go binary carries the build inside itself; the Node port reads the same
 * directory from disk, which is where `web/AGENTS.md` builds it and the Docker
 * image ships it. `FRONTEND_PATH` overrides it for a relocated deployment.
 */

export const FRONTEND_PATH = process.env['FRONTEND_PATH'] ?? 'web/dist';
