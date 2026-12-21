# Custom 3D Meshes (`/public/models/custom/`)

Place your custom 3D model files (`.glb`, `.gltf`, `.obj`) directly inside this folder (`/public/models/custom/`).

Files placed here are served statically by the game server at `/models/custom/<filename>` (e.g., `/models/custom/my-custom-frame.glb`).

### How to use in Developer Studio or Coded Game Builds:
1. Drop your 3D mesh file into this folder and commit/push your repository.
2. In Developer Studio (or when configuring custom bikes, wheelsets, parts, or forks), set the mesh's **Payload URL** to `/models/custom/<filename>` (e.g. `/models/custom/my-custom-frame.glb`).
3. The game will automatically load your permanent 3D mesh directly from code with zero cloud database upload required!
