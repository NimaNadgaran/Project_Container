import bpy
import math
import os

blend_path = os.path.join(os.getcwd(), 'glass_middle1.blend')
scene = bpy.context.scene

# Remap each particle's existing loop so the same distance is covered in less
# time near the core. The smooth periodic curve keeps the loop continuous.
acceleration = 0.62
particle_count = 0
for ob in bpy.data.objects:
    if not ob.name.startswith('Glass mote '):
        continue
    action = ob.animation_data.action if ob.animation_data else None
    if not action or not action.layers:
        continue
    bag = action.layers[0].strips[0].channelbag(action.slots[0])
    loc_curves = [fc for fc in bag.fcurves if fc.data_path == 'location']
    if not loc_curves:
        continue
    frames = sorted({float(k.co.x) for fc in loc_curves for k in fc.keyframe_points})
    if len(frames) < 2:
        continue
    first, last = frames[0], frames[-1]
    span = last - first
    for fc in bag.fcurves:
        if fc.data_path != 'location':
            continue
        for key in fc.keyframe_points:
            p = (key.co.x - first) / span
            # Derivative is smallest at either end and largest at the center.
            warped = p + acceleration * math.sin(2.0 * math.pi * p) / (2.0 * math.pi)
            key.co.x = first + span * warped
        fc.update()
    particle_count += 1

# Fade every crystal mote smoothly through the central sphere. This is based
# on world height, so all four shared glass materials disappear together.
for mat in bpy.data.materials:
    if not mat.name.startswith('Glass |') or not mat.use_nodes:
        continue
    nt = mat.node_tree
    nodes, links = nt.nodes, nt.links
    output = next((n for n in nodes if n.type == 'OUTPUT_MATERIAL'), None)
    shader = next((n for n in nodes if n.type == 'BSDF_PRINCIPLED'), None)
    if not output or not shader:
        continue
    # Remove an earlier center-fade network if this script is run again.
    for n in list(nodes):
        if n.get('center_fade_node'):
            nodes.remove(n)
    for link in list(output.inputs['Surface'].links):
        links.remove(link)
    geo = nodes.new('ShaderNodeNewGeometry'); geo.label = 'Particle world position'; geo['center_fade_node'] = True
    separate = nodes.new('ShaderNodeSeparateXYZ'); separate.label = 'Height'; separate['center_fade_node'] = True
    absolute = nodes.new('ShaderNodeMath'); absolute.operation = 'ABSOLUTE'; absolute.label = 'Distance from center'; absolute['center_fade_node'] = True
    fade = nodes.new('ShaderNodeMapRange'); fade.label = 'Fade through sphere'; fade['center_fade_node'] = True
    fade.clamp = True
    fade.interpolation_type = 'SMOOTHSTEP'
    fade.inputs['From Min'].default_value = 0.48
    fade.inputs['From Max'].default_value = 1.34
    fade.inputs['To Min'].default_value = 0.0
    fade.inputs['To Max'].default_value = 1.0
    transparent = nodes.new('ShaderNodeBsdfTransparent'); transparent.label = 'Invisible inside core'; transparent['center_fade_node'] = True
    mix = nodes.new('ShaderNodeMixShader'); mix.label = 'Center visibility'; mix['center_fade_node'] = True
    links.new(geo.outputs['Position'], separate.inputs['Vector'])
    links.new(separate.outputs['Z'], absolute.inputs[0])
    links.new(absolute.outputs[0], fade.inputs['Value'])
    links.new(fade.outputs['Result'], mix.inputs[0])
    links.new(transparent.outputs['BSDF'], mix.inputs[1])
    links.new(shader.outputs['BSDF'], mix.inputs[2])
    links.new(mix.outputs[0], output.inputs['Surface'])
    mat.surface_render_method = 'DITHERED'

# Widen and soften the corona falloff, then tint it barely warm above and cool
# below. UV Y is vertical because the halo plane faces the camera.
halo = bpy.data.materials.get('Corona | white center, cool blue falloff')
if halo and halo.use_nodes:
    nt = halo.node_tree
    nodes, links = nt.nodes, nt.links
    tex = next(n for n in nodes if n.type == 'TEX_COORD')
    radial = next(n for n in nodes if n.type == 'VALTORGB')
    alpha = next(n for n in nodes if n.type == 'VALTORGB' and n != radial)
    emission = next(n for n in nodes if n.type == 'EMISSION')

    cr = radial.color_ramp
    cr.interpolation = 'EASE'
    colors = [
        (0.057, (0.008, 0.020, 0.065, 1)),
        (0.061, (0.92, 0.95, 1.0, 1)),
        (0.068, (1.0, 1.0, 1.0, 1)),
        (0.080, (0.58, 0.72, 0.98, 1)),
        (0.097, (0.16, 0.28, 0.62, 1)),
        (0.116, (0.008, 0.018, 0.060, 1)),
    ]
    while len(cr.elements) > 1:
        cr.elements.remove(cr.elements[-1])
    cr.elements[0].position, cr.elements[0].color = colors[0]
    for pos, color in colors[1:]:
        e = cr.elements.new(pos); e.color = color

    ar = alpha.color_ramp
    ar.interpolation = 'EASE'
    levels = [(0.057, 0.0), (0.061, 0.52), (0.068, 0.70), (0.080, 0.42), (0.097, 0.13), (0.116, 0.0)]
    while len(ar.elements) > 1:
        ar.elements.remove(ar.elements[-1])
    ar.elements[0].position = levels[0][0]
    ar.elements[0].color = (levels[0][1],) * 3 + (1,)
    for pos, value in levels[1:]:
        e = ar.elements.new(pos); e.color = (value, value, value, 1)

    # Replace the direct radial-color link with a soft vertical tint multiply.
    for link in list(emission.inputs['Color'].links):
        links.remove(link)
    separate = nodes.new('ShaderNodeSeparateXYZ'); separate.label = 'Vertical color wash'
    tint = nodes.new('ShaderNodeValToRGB'); tint.label = 'Subtle red above, blue below'
    tint.color_ramp.interpolation = 'EASE'
    stops = [
        (0.0, (0.88, 0.94, 1.0, 1)),
        (0.22, (0.95, 0.975, 1.0, 1)),
        (0.43, (1.0, 1.0, 1.0, 1)),
        (0.57, (1.0, 1.0, 1.0, 1)),
        (0.80, (1.0, 0.975, 0.97, 1)),
        (1.0, (1.0, 0.90, 0.90, 1)),
    ]
    ramp = tint.color_ramp
    while len(ramp.elements) > 1:
        ramp.elements.remove(ramp.elements[-1])
    ramp.elements[0].position, ramp.elements[0].color = stops[0]
    for pos, color in stops[1:]:
        e = ramp.elements.new(pos); e.color = color
    multiply = nodes.new('ShaderNodeMixRGB'); multiply.blend_type = 'MULTIPLY'
    multiply.inputs[0].default_value = 0.68
    links.new(tex.outputs['UV'], separate.inputs['Vector'])
    links.new(separate.outputs['Y'], tint.inputs['Fac'])
    links.new(radial.outputs['Color'], multiply.inputs[1])
    links.new(tint.outputs['Color'], multiply.inputs[2])
    links.new(multiply.outputs['Color'], emission.inputs['Color'])

scene.frame_set(1)
bpy.context.view_layer.update()
bpy.ops.wm.save_as_mainfile(filepath=blend_path)
bpy.ops.render.render(write_still=True)
print('Updated particles:', particle_count)
