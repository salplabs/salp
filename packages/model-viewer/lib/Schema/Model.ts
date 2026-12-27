export interface IGeoSchema {
  description?: IGeoDescriptionSchema
  bones?: IBoneSchema[]
}

export interface IGeoDescriptionSchema {
  identifier?: string
  texture_width?: number
  texture_height?: number
  visible_bounds_width?: number
  visible_bounds_height?: number
  visible_bounds_offset?: [number, number, number]
}

export interface IBoneSchema {
  name?: string
  parent?: string
  binding?: string
  reset?: boolean
  debug?: boolean
  neverRender?: boolean
  render_group_id?: number
  inflate?: number
  pivot?: [number, number, number]
  rotation?: [number, number, number]
  bind_pose_rotation?: [number, number, number]
  mirror?: boolean
  cubes?: ICubeSchema[]
  locators?: Record<
    string,
    TVector | { offset: TVector; rotation?: TVector; ignore_inherited_scale?: boolean }
  >
  poly_mesh?: IPolyMesh
  texture_meshes?: ITextureMesh[]
}

export type TVector = [number, number, number]
export interface IPolyMesh {
  normalized_uvs?: boolean
  positions?: TVector[]
  normals?: TVector[]
  uvs?: [number, number][]
  polys?: Array<Array<[number, number, number]>> | 'tri_list' | 'quad_list'
}
export interface ITextureMesh {
  texture?: string
  position?: TVector
  local_pivot?: TVector
  rotation?: TVector
  scale?: TVector
}
export interface ICubeSchema {
  origin?: [number, number, number]
  size?: [number, number, number]
  uv?: [number, number] | IUVObj
  rotation?: [number, number, number]
  pivot?: [number, number, number]
  inflate?: number
  mirror?: boolean
}
export interface IUVObj {
  north?: IUVConfig
  south?: IUVConfig
  east?: IUVConfig
  west?: IUVConfig
  up?: IUVConfig
  down?: IUVConfig
}
export interface IUVConfig {
  uv?: [number, number]
  uv_size?: [number, number]
  uv_rotation?: number
  material_instance?: string
}
