import bpy, math, random, os
from mathutils import Vector

random.seed(817)
bpy.ops.object.select_all(action='SELECT'); bpy.ops.object.delete(use_global=False)
scene=bpy.context.scene
scene.render.engine='CYCLES'; scene.cycles.samples=12; scene.cycles.use_denoising=True
scene.render.resolution_x=900; scene.render.resolution_y=900; scene.render.resolution_percentage=100
scene.render.image_settings.file_format='PNG'; scene.render.image_settings.color_mode='RGBA'
scene.view_settings.view_transform='AgX'

def make_material(name, color, rough=.2, metal=0, transmission=0, emission=None, power=0):
    m=bpy.data.materials.new(name); m.diffuse_color=(*color,1); m.use_nodes=True
    p=m.node_tree.nodes.get('Principled BSDF')
    p.inputs['Base Color'].default_value=(*color,1); p.inputs['Roughness'].default_value=rough
    p.inputs['Metallic'].default_value=metal; p.inputs['Transmission Weight'].default_value=transmission
    p.inputs['IOR'].default_value=1.46
    if emission:
        p.inputs['Emission Color'].default_value=(*emission,1); p.inputs['Emission Strength'].default_value=power
    return m

coremat=make_material('Sphere | luminous seamless silver-blue',(.30,.39,.53),.22,.35,0,(.08,.12,.2),.12)
clear=make_material('Glass | nearly colorless crystal',(.82,.91,1),.055,0,.82)
blue=make_material('Glass | whisper of blue',(.57,.77,1),.06,0,.82)
rose=make_material('Glass | whisper of rose',(1,.65,.63),.06,0,.82)
gold=make_material('Glass | whisper of gold',(1,.84,.57),.06,0,.82)
star=make_material('Background | distant stars',(.17,.23,.34),.5,0,0,(.12,.18,.3),.35)

def area(name,loc,power,color,size):
    bpy.ops.object.light_add(type='AREA',location=loc); o=bpy.context.object
    o.name=name; o.data.energy=power; o.data.color=color; o.data.shape='DISK'; o.data.size=size
    o.rotation_euler=(Vector((0,0,0))-o.location).to_track_quat('-Z','Y').to_euler()
    return o
area('Soft cool key',(-4,-5,4),260,(.62,.79,1),4)
area('Soft warm edge',(3,1,2),340,(1,.68,.43),3)
area('Low blue fill',(1,-3,-4),180,(.3,.52,1),4)
area('Long sphere reflection strip',(0,-5,1.2),110,(.88,.94,1),1.3)

# A smooth, brighter core with no rings, seams, or outline geometry.
bpy.ops.mesh.primitive_uv_sphere_add(segments=96,ring_count=64,radius=.77,location=(0,0,0))
core=bpy.context.object; core.name='Bright seamless central sphere'; core.data.materials.append(coremat)
for face in core.data.polygons: face.use_smooth=True

# These small lights sit around the core and create reflections on passing glass motes.
def point(name,loc,power,color,radius):
    bpy.ops.object.light_add(type='POINT',location=loc); o=bpy.context.object
    o.name=name; o.data.energy=power; o.data.color=color; o.data.shadow_soft_size=radius
point('Core reflection light | cool',(0,-.94,.18),75,(.55,.78,1),.12)
point('Core reflection light | warm',(.38,-.9,-.25),42,(1,.63,.38),.1)

# Low contrast stars stay sparse toward the corners.
for i in range(110):
    x=random.uniform(-5.3,5.3); z=random.uniform(-5.3,5.3)
    if (x/5.2)**2+(z/5.2)**2>1: continue
    radius=random.uniform(.004,.013)
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1,radius=radius,location=(x,2.5,z))
    ob=bpy.context.object; ob.name='Small distant star'; ob.data.materials.append(star)

# A radial transparent emission plane makes a soft white halo around the sphere.
bpy.ops.mesh.primitive_plane_add(size=12.8,location=(0,1.5,0),rotation=(math.pi/2,0,0))
halo=bpy.context.object; halo.name='Soft white halo around sphere'
hm=bpy.data.materials.new('Halo | soft white radial fade'); hm.use_nodes=True; hm.diffuse_color=(1,1,1,.12)
nodes=hm.node_tree.nodes; nodes.clear(); links=hm.node_tree.links
tex=nodes.new('ShaderNodeTexCoord')
center=nodes.new('ShaderNodeCombineXYZ'); center.inputs['X'].default_value=.5; center.inputs['Y'].default_value=.5
dist=nodes.new('ShaderNodeVectorMath'); dist.operation='DISTANCE'
links.new(tex.outputs['UV'],dist.inputs[0]); links.new(center.outputs[0],dist.inputs[1])
ramp=nodes.new('ShaderNodeValToRGB'); ramp.color_ramp.interpolation='EASE'
cr=ramp.color_ramp; cr.elements.remove(cr.elements[1])
cr.elements[0].position=0; cr.elements[0].color=(0,0,0,1)
for position,value in [(.055,0),(.06,.12),(.075,.18),(.10,.11),(.15,0)]:
    e=cr.elements.new(position); e.color=(value,value,value,1)
links.new(dist.outputs['Value'],ramp.inputs['Fac'])
transparent=nodes.new('ShaderNodeBsdfTransparent')
emission=nodes.new('ShaderNodeEmission'); emission.inputs['Color'].default_value=(1,1,1,1); emission.inputs['Strength'].default_value=2.2
mix=nodes.new('ShaderNodeMixShader'); links.new(ramp.outputs['Color'],mix.inputs[0]); links.new(transparent.outputs[0],mix.inputs[1]); links.new(emission.outputs[0],mix.inputs[2])
out=nodes.new('ShaderNodeOutputMaterial'); links.new(mix.outputs[0],out.inputs['Surface'])
halo.data.materials.append(hm)

# Use shared, nearly spherical low-poly meshes. At this scale they read as glass glints,
# while retaining real transmission and reflections from the central sphere.
templates=[]
for mat in [clear,blue,rose,gold]:
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1,radius=1,location=(0,0,0))
    tmp=bpy.context.object; mesh=tmp.data; mesh.name='Shared subpixel glass grain'; mesh.materials.append(mat)
    templates.append(mesh); bpy.data.objects.remove(tmp,do_unlink=True)

def add_looping_motion(ob,phase,lane_in,lane_out,y):
    # One full pass now takes 960 frames, for a slower 40 second cycle at 24 fps.
    start=1-phase*960; outer=3.55; waist=.72
    # Multiple points follow a rounded hourglass envelope instead of straight sides.
    for step,z in enumerate([5.8,4.35,2.9,1.45,0,-1.45,-2.9,-4.35,-5.8]):
        t=step/8
        width=waist+(outer-waist)*(z/5.8)**2
        frame=start+960*t
        # Pull particles inward toward the core, then gradually release them into
        # independent outward paths. The small random offsets soften the flow edge.
        if z < 0:
            blend=max(0,min(1,-z/1.45)); blend=blend*blend*(3-2*blend)
            lane=lane_in*(1-blend)+lane_out*blend
        else:
            lane=lane_in
        jitter=.035+.11*abs(z)/5.8
        x=lane*width+random.gauss(0,jitter)
        ob.location=(x,y,z); ob.keyframe_insert(data_path='location',frame=frame,group='Particle flow')
    action=ob.animation_data.action
    bag=action.layers[0].strips[0].channelbag(action.slots[0])
    for fc in bag.fcurves:
        for key in fc.keyframe_points: key.interpolation='LINEAR'
        cycle=fc.modifiers.new('CYCLES'); cycle.mode_before='REPEAT'; cycle.mode_after='REPEAT'

# Thousands of tiny motes stream from the top, disappear behind the core,
# and fan out beneath it. Their phase offsets keep the flow continuous.
particle_count=5600
mesh_weights=[.76,.12,.065,.055]
for i in range(particle_count):
    phase=random.random(); z=5.8-11.6*phase
    # A shared rounded streamline envelope stays narrow near the sphere and opens at both ends.
    lane_in=random.gauss(0,.48)
    while abs(lane_in)>1.4: lane_in=random.gauss(0,.48)
    lane_out=random.gauss(0,.53)
    while abs(lane_out)>1.5: lane_out=random.gauss(0,.53)
    y=random.gauss(0,.22)
    y=max(-.62,min(.62,y))
    mesh=random.choices(templates,weights=mesh_weights,k=1)[0]
    ob=bpy.data.objects.new('Glass mote %04d'%i,mesh); bpy.context.collection.objects.link(ob)
    size=random.choices([random.uniform(.007,.012),random.uniform(.012,.019),random.uniform(.019,.026)],[.72,.25,.03])[0]
    ob.scale=(size*random.uniform(.8,1.15),size*random.uniform(.72,1.05),size*random.uniform(.8,1.18))
    ob.rotation_euler=tuple(random.uniform(0,math.tau) for _ in range(3))
    add_looping_motion(ob,phase,lane_in,lane_out,y)

scene.frame_start=1; scene.frame_end=960; scene.render.fps=24; scene.frame_set(1)
scene.world.use_nodes=True
world=scene.world.node_tree.nodes.get('Background'); world.inputs['Color'].default_value=(.0015,.0025,.008,1); world.inputs['Strength'].default_value=.18
scene.render.film_transparent=False; scene.render.filepath=os.path.join(os.getcwd(),'glass_galaxy.png')
bpy.ops.object.camera_add(location=(0,-15.5,0)); cam=bpy.context.object; cam.name='Front camera'; cam.rotation_euler=(Vector((0,0,0))-cam.location).to_track_quat('-Z','Y').to_euler(); cam.data.type='ORTHO'; cam.data.ortho_scale=11.4; scene.camera=cam
bpy.context.view_layer.objects.active=core; core.select_set(True)
for area_view in bpy.context.screen.areas:
    if area_view.type=='VIEW_3D': area_view.spaces.active.region_3d.view_perspective='CAMERA'

bpy.ops.wm.save_as_mainfile(filepath=os.path.join(os.getcwd(),'glass_galaxy.blend'))
bpy.ops.render.render(write_still=True)
