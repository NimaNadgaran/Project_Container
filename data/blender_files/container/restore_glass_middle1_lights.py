import bpy, os

scene=bpy.context.scene
source=os.path.join(os.getcwd(),'glass_galaxy.blend')
light_names={
    'Soft cool key','Soft warm edge','Low blue fill','Long sphere reflection strip',
    'Core reflection light | cool','Core reflection light | warm'
}
existing={o.name for o in bpy.data.objects}
with bpy.data.libraries.load(source,link=False) as (src,dst):
    dst.objects=[name for name in src.objects if name in light_names and name not in existing]
for ob in dst.objects:
    if ob is not None: scene.collection.objects.link(ob)

scene.frame_set(1)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(os.getcwd(),'glass_middle1.blend'))
bpy.ops.render.render(write_still=True)
