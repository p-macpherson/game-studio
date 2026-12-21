---
name: blender-modelling
description: Building, editing, rigging and animating 3D models with headless Blender scripts (bpy), and exporting them for the engine. Use for models built from scratch (hard-surface, geometric, modular, low-poly), precise edits to generated models, fixing rigs, hand-made rigs and clips for props.
---
# Headless Blender for game models

Run scripts with `blender -b --factory-startup --python script.py -- args`. Pass paths as arguments and read
them from `sys.argv[sys.argv.index("--") + 1:]`. Look at your result: render a still (Workbench is fast), or
spawn the model in the engine and take a screenshot.

## Conventions
- glTF is Y-up and Blender is Z-up; the importer and exporter convert. In Blender, the model's front faces
  **-Y** (glTF +Z, the engine's forward). Metres throughout.
- Work from the model's `base` in `model.json` (its newest mesh without a skeleton), write your result to
  `source/edited.glb`, then call the `finalize_model` tool with `from: source/edited.glb`. Finalize welds,
  scales, enforces the engine's vertex limit and renders the thumbnail. A result without a skeleton becomes the
  new `base` and leaves the model unrigged: rig it again with the tools, which start from it. To keep an
  existing rig instead, edit the rigged file (`source` in `model.json`) and export with its skeleton.
- Never write meshes with more than 65,535 vertices per primitive (the engine uses 16-bit indices). Before
  exporting, clear custom split normals, or the exporter splits every vertex per triangle corner.

## Skeleton

```python
import sys, bpy
src, out = sys.argv[sys.argv.index("--") + 1:]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src)
meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
arm = next((o for o in bpy.context.scene.objects if o.type == "ARMATURE"), None)
# ... edit ...
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_skins=True, export_animations=True)
```

## Building from scratch
For geometric and hard-surface models, modular pieces and low-poly styles. Build in a script, never by hand: the
script is the model's source (`source/build.py`), so a change is an edit and a re-run.

```python
import sys, bpy, bmesh
out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)

def material(name, rgb, roughness=0.8, metallic=0.0):
    m = bpy.data.materials.new(name); m.use_nodes = True
    bsdf = m.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = (*rgb, 1)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    return m

def box(name, size, at, mat, bevel=0.0):
    """A box `size` metres (x, y, z), its base centred on `at`."""
    bpy.ops.mesh.primitive_cube_add(size=1, location=(at[0], at[1], at[2] + size[2] / 2))
    ob = bpy.context.object; ob.name = name; ob.scale = size
    bpy.ops.object.transform_apply(scale=True)
    if bevel:
        mod = ob.modifiers.new("bevel", "BEVEL"); mod.width = bevel; mod.segments = 1
    ob.data.materials.append(mat)
    return ob

wood = material("wood", (0.45, 0.28, 0.15))
box("crate", (0.6, 0.6, 0.6), (0, 0, 0), wood, bevel=0.02)
# ... more parts ...
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_apply=True)
```

- **Size and placement:** model at the real size in metres, the base on the ground (z = 0) centred on the
  origin, front facing -Y. For a modular piece, put the origin where it snaps (a corner or the centre of an edge)
  and make its sizes whole steps of the grid, so pieces meet without gaps. Say the grid and pivot in your report.
- **Shading:** flat-shaded (Blender's default for primitives) for faceted and low-poly looks; for rounded parts,
  `bpy.ops.object.shade_smooth_by_angle()`. A small bevel (1–3 cm, one segment) catches light on hard edges and
  reads much better than a sharp box.
- **Materials:** one Principled BSDF per material: base colour, roughness, metallic 0 unless it's bare metal. Keep
  the palette to the Art Style's. For a surface, use the project's tileable textures (`assets/textures/<name>/`:
  `<name>.png`, `<name>_normal.png`, `<name>_roughness.png`) as image textures, with UVs from
  `bpy.ops.uv.cube_project(cube_size=<the texture's tile in metres>)` so they tile at the right scale.
- **Budget:** a prop is usually a few hundred to a few thousand triangles. Don't subdivide for smoothness.
- **Mechanisms:** build a moving part (lid, door, drawer, wheel) as its own object with its origin on its pivot.
  Then rig it as in "Prop rigs" below, or, for one hinge, leave the mesh whole and use the `rig_prop` tool.
- **Look at it** before finalizing: render a Workbench still from the front three-quarter. After finalizing,
  `preview_model` shows it in the engine.

Write `source/built.glb`, then `finalize_model` with `from`, `height` and `description` (that makes the model,
model.json included).

## Rigging generated characters
Keep UniRig's smooth weights. Generated meshes are one connected piece, so making parts rigid needs real part
segmentation first. Nearest-bone rigid weights (per vertex, or per face with the seams split) were tried and
make things worse: spikes, holes and torn flaps. If one joint deforms badly, smooth the weights locally
around it (Weight Paint → Smooth on the vertices near that joint) rather than re-weighting the whole mesh.

## Prop rigs
Use the `rig_prop` tool for hinges (lids, doors, hatches): it cuts, caps, rigs and adds `open`/`close` clips
(see `gen/blender/rig_prop.py` in the studio for how). Hand-rig in Blender only for mechanisms it can't express
(two hinges, sliding parts), following the same pattern: split the moving part off along its seam, cap the
cut, give each piece one bone with weight 1, and key rotations about the hinge axis.

## Clips
One action per clip; the action name becomes the engine's clip name (`Animator.clip`).

```python
import math
arm.animation_data_create()
action = bpy.data.actions.new("open"); arm.animation_data.action = action
pb = arm.pose.bones["lid"]; pb.rotation_mode = "XYZ"
for frame, deg in ((1, 0), (24, -100)):
    pb.rotation_euler = (math.radians(deg), 0, 0); pb.keyframe_insert("rotation_euler", frame=frame)
# For several clips: set action.use_fake_user = True on each, and export with export_animation_mode="ACTIONS".
```
Check clips in the engine: the `assets` command lists each model's `animations`, and an entity with
`{"Animator": {"clip": "open"}}` plays one.
