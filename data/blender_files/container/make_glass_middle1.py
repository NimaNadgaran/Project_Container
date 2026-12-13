import bpy, math, os
from mathutils import Vector

# Run this with glass_galaxy.blend open. The original remains unchanged.
scene=bpy.context.scene
core=bpy.data.objects.get('Bright seamless central sphere')
camera=bpy.data.objects.get('Front camera')
if core is None or camera is None:
    raise RuntimeError('Open glass_galaxy.blend before running this script')

# Keep only the central eclipse, its camera, and the new corona plane.
for ob in list(bpy.data.objects):
    if ob not in (core,camera): bpy.data.objects.remove(ob,do_unlink=True)

core.name='Black eclipse sphere'
black=bpy.data.materials.new('Sphere | deep black silhouette'); black.diffuse_color=(0,0,0,1); black.use_nodes=True
bsdf=black.node_tree.nodes.get('Principled BSDF')
bsdf.inputs['Base Color'].default_value=(0,0,0,1)
bsdf.inputs['Metallic'].default_value=0
bsdf.inputs['Roughness'].default_value=1
bsdf.inputs['Transmission Weight'].default_value=0
core.data.materials.clear(); core.data.materials.append(black)

# A camera-facing radial emission plane creates the bright white rim and blue-white fade.
bpy.ops.mesh.primitive_plane_add(size=12.8,location=(0,1.35,0),rotation=(math.pi/2,0,0))
halo=bpy.context.object; halo.name='White corona | soft radial fade'
mat=bpy.data.materials.new('Corona | white center, cool blue falloff'); mat.use_nodes=True
nodes=mat.node_tree.nodes; nodes.clear(); links=mat.node_tree.links
tex=nodes.new('ShaderNodeTexCoord')
center=nodes.new('ShaderNodeCombineXYZ'); center.inputs['X'].default_value=.5; center.inputs['Y'].default_value=.5
dist=nodes.new('ShaderNodeVectorMath'); dist.operation='DISTANCE'
links.new(tex.outputs['UV'],dist.inputs[0]); links.new(center.outputs[0],dist.inputs[1])

color=nodes.new('ShaderNodeValToRGB'); color.color_ramp.interpolation='EASE'
cr=color.color_ramp; cr.elements[0].position=.058; cr.elements[0].color=(.01,.025,.08,1)
cr.elements[1].position=.105; cr.elements[1].color=(.01,.025,.10,1)
for pos,col in [(.0605,(1,1,1,1)),(.066,(1,1,1,1)),(.075,(.62,.76,1,1)),(.09,(.18,.32,.72,1))]:
    e=cr.elements.new(pos); e.color=col

alpha=nodes.new('ShaderNodeValToRGB'); alpha.color_ramp.interpolation='EASE'
ar=alpha.color_ramp; ar.elements[0].position=.058; ar.elements[0].color=(0,0,0,1)
ar.elements[1].position=.105; ar.elements[1].color=(0,0,0,1)
for pos,value in [(.0605,.82),(.066,.72),(.075,.44),(.09,.16)]:
    e=ar.elements.new(pos); e.color=(value,value,value,1)
links.new(dist.outputs['Value'],color.inputs['Fac']); links.new(dist.outputs['Value'],alpha.inputs['Fac'])
emit=nodes.new('ShaderNodeEmission'); emit.inputs['Strength'].default_value=2.7
links.new(color.outputs['Color'],emit.inputs['Color'])
transparent=nodes.new('ShaderNodeBsdfTransparent')
mix=nodes.new('ShaderNodeMixShader'); links.new(alpha.outputs['Color'],mix.inputs[0]); links.new(transparent.outputs[0],mix.inputs[1]); links.new(emit.outputs[0],mix.inputs[2])
out=nodes.new('ShaderNodeOutputMaterial'); links.new(mix.outputs[0],out.inputs['Surface'])
halo.data.materials.append(mat)

camera.location=(0,-15.5,0); camera.rotation_euler=(Vector((0,0,0))-camera.location).to_track_quat('-Z','Y').to_euler()
camera.data.type='ORTHO'; camera.data.ortho_scale=3.9; scene.camera=camera
scene.render.engine='CYCLES'; scene.cycles.samples=48; scene.cycles.use_denoising=True
scene.render.resolution_x=1020; scene.render.resolution_y=640; scene.render.resolution_percentage=100
scene.render.image_settings.file_format='PNG'; scene.render.image_settings.color_mode='RGBA'
scene.view_settings.view_transform='AgX'
scene.world.use_nodes=True
world=scene.world.node_tree.nodes.get('Background'); world.inputs['Color'].default_value=(.001,.003,.012,1); world.inputs['Strength'].default_value=.25
scene.render.film_transparent=False; scene.render.filepath=os.path.join(os.getcwd(),'glass_middle1.png')
scene.frame_set(1)

for area in bpy.context.screen.areas:
    if area.type=='VIEW_3D': area.spaces.active.region_3d.view_perspective='CAMERA'

bpy.ops.wm.save_as_mainfile(filepath=os.path.join(os.getcwd(),'glass_middle1.blend'))
bpy.ops.render.render(write_still=True)
