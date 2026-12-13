import bpy
import os

mat = bpy.data.materials['Corona | white center, cool blue falloff']
nodes, links = mat.node_tree.nodes, mat.node_tree.links
alpha_node = next(l.from_node for l in links
                  if l.to_node.type == 'MIX_SHADER' and l.to_socket.name == 'Factor')
radial_node = next(l.from_node for l in links
                   if l.to_socket.name == 'Color1' and l.from_node.type == 'VALTORGB')
tint_node = next(n for n in nodes if n.type == 'VALTORGB' and n.label == 'Subtle red above, blue below')
tint_node.label = 'Neutral white above, blue below'

def set_color_ramp(ramp, stops):
    ramp.interpolation = 'EASE'
    while len(ramp.elements) > 1:
        ramp.elements.remove(ramp.elements[-1])
    ramp.elements[0].position = stops[0][0]
    ramp.elements[0].color = stops[0][1]
    for position, color in stops[1:]:
        element = ramp.elements.new(position)
        element.color = color

def set_alpha_ramp(ramp, stops):
    ramp.interpolation = 'EASE'
    while len(ramp.elements) > 1:
        ramp.elements.remove(ramp.elements[-1])
    ramp.elements[0].position = stops[0][0]
    value = stops[0][1]
    ramp.elements[0].color = (value, value, value, 1)
    for position, value in stops[1:]:
        element = ramp.elements.new(position)
        element.color = (value, value, value, 1)

# Add finer, evenly eased transitions from the bright inner corona to the
# dim outer blue haze.
set_color_ramp(radial_node.color_ramp, [
    (0.057, (0.008, 0.020, 0.065, 1)),
    (0.060, (0.72, 0.80, 0.94, 1)),
    (0.062, (0.94, 0.97, 1.0, 1)),
    (0.065, (1.0, 1.0, 1.0, 1)),
    (0.068, (1.0, 1.0, 1.0, 1)),
    (0.071, (0.88, 0.93, 1.0, 1)),
    (0.075, (0.72, 0.82, 0.98, 1)),
    (0.080, (0.58, 0.72, 0.98, 1)),
    (0.086, (0.43, 0.59, 0.88, 1)),
    (0.093, (0.29, 0.43, 0.76, 1)),
    (0.101, (0.19, 0.33, 0.66, 1)),
    (0.110, (0.12, 0.23, 0.51, 1)),
    (0.121, (0.08, 0.15, 0.38, 1)),
    (0.135, (0.045, 0.085, 0.22, 1)),
    (0.150, (0.008, 0.018, 0.060, 1)),
])

# The opacity follows the same longer, finer falloff so distant light is weak.
set_alpha_ramp(alpha_node.color_ramp, [
    (0.057, 0.0),
    (0.060, 0.18),
    (0.062, 0.34),
    (0.065, 0.45),
    (0.068, 0.48),
    (0.071, 0.44),
    (0.075, 0.37),
    (0.080, 0.30),
    (0.086, 0.23),
    (0.093, 0.17),
    (0.101, 0.12),
    (0.110, 0.08),
    (0.121, 0.048),
    (0.135, 0.020),
    (0.150, 0.0),
])

# Keep the upper half neutral white. The lower half moves gradually from
# neutral white to a very light blue, with no red tint.
set_color_ramp(tint_node.color_ramp, [
    (0.00, (0.86, 0.92, 1.0, 1)),
    (0.12, (0.89, 0.94, 1.0, 1)),
    (0.26, (0.93, 0.965, 1.0, 1)),
    (0.39, (0.97, 0.985, 1.0, 1)),
    (0.48, (0.995, 0.998, 1.0, 1)),
    (0.55, (1.0, 1.0, 1.0, 1)),
    (0.68, (1.0, 1.0, 1.0, 1)),
    (0.82, (1.0, 1.0, 1.0, 1)),
    (1.00, (1.0, 1.0, 1.0, 1)),
])

scene = bpy.context.scene
scene.frame_set(1)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(os.getcwd(), 'glass_middle1.blend'))
bpy.ops.render.render(write_still=True)
