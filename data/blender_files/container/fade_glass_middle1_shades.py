import bpy
import os

blend_path = os.path.join(os.getcwd(), 'glass_middle1.blend')
mat = bpy.data.materials['Corona | white center, cool blue falloff']
nodes = mat.node_tree.nodes
links = mat.node_tree.links
ramps = [n for n in nodes if n.type == 'VALTORGB']
alpha_node = next(l.from_node for l in links if l.to_node.type == 'MIX_SHADER' and l.to_socket.name == 'Factor')
radial_node = next(l.from_node for l in links if l.to_socket.name == 'Color1' and l.from_node.type == 'VALTORGB')
color_ramp = radial_node.color_ramp
alpha_ramp = alpha_node.color_ramp

# Let the bright corona fade gradually over a wider distance from the sphere.
color_ramp.interpolation = 'EASE'
color_stops = [
    (0.057, (0.008, 0.020, 0.065, 1)),
    (0.061, (0.92, 0.95, 1.0, 1)),
    (0.068, (1.0, 1.0, 1.0, 1)),
    (0.082, (0.58, 0.72, 0.98, 1)),
    (0.103, (0.16, 0.28, 0.62, 1)),
    (0.125, (0.07, 0.12, 0.30, 1)),
    (0.150, (0.008, 0.018, 0.060, 1)),
]
while len(color_ramp.elements) > 1:
    color_ramp.elements.remove(color_ramp.elements[-1])
color_ramp.elements[0].position, color_ramp.elements[0].color = color_stops[0]
for position, color in color_stops[1:]:
    element = color_ramp.elements.new(position)
    element.color = color

alpha_ramp.interpolation = 'EASE'
alpha_stops = [
    (0.057, 0.0),
    (0.061, 0.34),
    (0.068, 0.48),
    (0.082, 0.30),
    (0.103, 0.10),
    (0.125, 0.035),
    (0.150, 0.0),
]
while len(alpha_ramp.elements) > 1:
    alpha_ramp.elements.remove(alpha_ramp.elements[-1])
alpha_ramp.elements[0].position = alpha_stops[0][0]
alpha_ramp.elements[0].color = (alpha_stops[0][1],) * 3 + (1,)
for position, value in alpha_stops[1:]:
    element = alpha_ramp.elements.new(position)
    element.color = (value, value, value, 1)

bpy.context.scene.frame_set(1)
bpy.ops.wm.save_as_mainfile(filepath=blend_path)
bpy.ops.render.render(write_still=True)
