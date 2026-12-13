import bpy
from pathlib import Path

scene = bpy.context.scene
project_root = Path(__file__).resolve().parent.parent
public_dir = project_root / 'public'
temporary_video = public_dir / '.glass_middle1-render.webm'
final_video = public_dir / 'glass_middle1.webm'

# Use the same square camera, resolution, and Cycles sample count as the source render.
scene.render.engine = 'CYCLES'
scene.render.resolution_x = 900
scene.render.resolution_y = 900
scene.render.resolution_percentage = 100
scene.cycles.samples = 16
scene.cycles.use_denoising = True
scene.render.use_persistent_data = True

# Prefer the local NVIDIA OptiX device, with CPU fallback on other machines.
preferences = bpy.context.preferences.addons['cycles'].preferences
try:
    preferences.compute_device_type = 'OPTIX'
    preferences.get_devices()
    devices = list(preferences.devices)
    for device in devices:
        device.use = device.type == 'OPTIX'
    has_optix = any(device.type == 'OPTIX' and device.use for device in devices)
except Exception:
    has_optix = False
scene.cycles.device = 'GPU' if has_optix else 'CPU'

# The source scene is a 960-frame / 24-fps cycle; render it at native timing.
scene.frame_start = 1
scene.frame_end = 960
scene.frame_step = 1
scene.render.fps = 24
scene.render.image_settings.media_type = 'VIDEO'
scene.render.image_settings.file_format = 'FFMPEG'
scene.render.ffmpeg.format = 'WEBM'
scene.render.ffmpeg.codec = 'WEBM'
scene.render.ffmpeg.constant_rate_factor = 'HIGH'
scene.render.ffmpeg.ffmpeg_preset = 'GOOD'
scene.render.filepath = str(temporary_video)
scene.render.use_file_extension = True

bpy.ops.render.render(animation=True)
# Keep the current landing asset in place until the replacement has finished.
temporary_video.replace(final_video)
