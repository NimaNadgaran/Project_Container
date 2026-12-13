import bpy, os

scene=bpy.context.scene
source=os.path.join(os.getcwd(),'glass_galaxy.blend')
core=bpy.data.objects.get('Black eclipse sphere')
camera=bpy.data.objects.get('Front camera')
if core is None or camera is None:
    raise RuntimeError('Open glass_middle1.blend before running this script')

# Bring over the original animated mote objects and their shared glass meshes/actions.
with bpy.data.libraries.load(source,link=False) as (src,dst):
    dst.objects=[name for name in src.objects if name and name.startswith('Glass mote ')]
for ob in dst.objects:
    if ob is not None:
        scene.collection.objects.link(ob)

# Fade only the outer silhouette of the dark sphere into the corona.
edge=bpy.data.materials.new('Sphere | soft fading eclipse edge'); edge.use_nodes=True
nodes=edge.node_tree.nodes; nodes.clear(); links=edge.node_tree.links
layer=nodes.new('ShaderNodeLayerWeight'); layer.inputs['Blend'].default_value=.5
ramp=nodes.new('ShaderNodeValToRGB'); ramp.color_ramp.interpolation='EASE'
cr=ramp.color_ramp; cr.elements[0].position=0; cr.elements[0].color=(1,1,1,1)
cr.elements[1].position=1; cr.elements[1].color=(0,0,0,1)
for position,value in [(.6,1),(.78,.95),(.88,.7),(.96,.25)]:
    e=cr.elements.new(position); e.color=(value,value,value,1)
links.new(layer.outputs['Facing'],ramp.inputs['Fac'])
transparent=nodes.new('ShaderNodeBsdfTransparent')
black=nodes.new('ShaderNodeEmission'); black.inputs['Color'].default_value=(0,0,0,1); black.inputs['Strength'].default_value=1
mix=nodes.new('ShaderNodeMixShader'); links.new(ramp.outputs['Color'],mix.inputs[0]); links.new(transparent.outputs[0],mix.inputs[1]); links.new(black.outputs[0],mix.inputs[2])
out=nodes.new('ShaderNodeOutputMaterial'); links.new(mix.outputs[0],out.inputs['Surface'])
core.data.materials.clear(); core.data.materials.append(edge)

# Restore the full-stream framing while keeping the middle halo and animated particles.
camera.data.type='ORTHO'; camera.data.ortho_scale=11.4; scene.camera=camera
scene.render.engine='CYCLES'; scene.cycles.samples=16; scene.cycles.use_denoising=True
scene.render.resolution_x=900; scene.render.resolution_y=900; scene.render.resolution_percentage=100
scene.frame_start=1; scene.frame_end=960; scene.render.fps=24; scene.frame_set(1)
scene.render.image_settings.file_format='PNG'; scene.render.image_settings.color_mode='RGBA'
scene.render.filepath=os.path.join(os.getcwd(),'glass_middle1.png')
bpy.context.view_layer.objects.active=core; core.select_set(True)

bpy.ops.wm.save_as_mainfile(filepath=os.path.join(os.getcwd(),'glass_middle1.blend'))
bpy.ops.render.render(write_still=True)
