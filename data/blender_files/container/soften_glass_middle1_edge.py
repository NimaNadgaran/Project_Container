import bpy, os

mat=bpy.data.materials['Sphere | soft fading eclipse edge']
ramp=next(n for n in mat.node_tree.nodes if n.type=='VALTORGB').color_ramp
while len(ramp.elements)>1:
    ramp.elements.remove(ramp.elements[-1])
ramp.elements[0].position=0; ramp.elements[0].color=(1,1,1,1)
ramp.elements.new(1).color=(0,0,0,1)
for position,value in [(.6,1),(.78,.95),(.88,.7),(.96,.25)]:
    ramp.elements.new(position).color=(value,value,value,1)

scene=bpy.context.scene; scene.frame_set(1)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(os.getcwd(),'glass_middle1.blend'))
bpy.ops.render.render(write_still=True)
