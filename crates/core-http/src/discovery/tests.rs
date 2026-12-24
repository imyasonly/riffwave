use crate::{discover_workspace_routes, HttpMethod, RouteFramework};
use std::fs;

#[test]
fn spring_annotations_comments_aliases_and_parameters() {
    let root = tempfile::tempdir().unwrap();
    fs::write(
        root.path().join("Orders.java"),
        r#"
/** 订单管理 */
@RestController
@RequestMapping(path = {"/admin", "/api"})
public class Orders {
    // @GetMapping("/ignore")
    private static final String LIST = "/orders";
    /** 查询订单列表
     * @group 交易中心
     * @param keyword 关键词
     */
    @RequestMapping(
        value = {LIST, "/all"},
        method = {RequestMethod.GET, RequestMethod.POST},
        produces = "application/json")
    public List<Order> list(@RequestParam(name = "q") String keyword, @RequestParam int page) {
        return service.list();
    }
    @PostMapping
    public void save(@RequestBody Order order) {
        // 保存当前订单
        service.save(order);
    }
    @DeleteMapping("/{id}")
    @Operation(summary = "按编号删除", tags = {"回收站"})
    public void remove(@PathVariable Long id) {}
}
"#,
    )
    .unwrap();
    let routes = discover_workspace_routes(root.path()).unwrap();
    assert_eq!(routes.len(), 12);
    let list = routes
        .iter()
        .find(|r| r.path == "/admin/orders" && r.method == HttpMethod::Get)
        .unwrap();
    assert_eq!(list.handler_name.as_deref(), Some("list"));
    assert_eq!(list.group.as_deref(), Some("交易中心"));
    assert_eq!(list.summary.as_deref(), Some("查询订单列表"));
    assert_eq!(list.query_params, ["q", "page"]);
    assert_eq!(list.line_number, 12);
    let create = routes.iter().find(|r| r.path == "/api").unwrap();
    assert_eq!(create.summary.as_deref(), Some("保存当前订单"));
    assert_eq!(create.group.as_deref(), Some("订单管理"));
    assert_eq!(create.body_kind.as_deref(), Some("json"));
    let delete = routes.iter().find(|r| r.path == "/admin/{id}").unwrap();
    assert_eq!(delete.summary.as_deref(), Some("按编号删除"));
    assert_eq!(delete.group.as_deref(), Some("回收站"));
}

#[test]
fn polyglot_workspace_keeps_group_prefix_documentation_and_location() {
    use RouteFramework::*;
    let dir = tempfile::tempdir().unwrap();
    for (file, code) in [
        (
            "Users.kt",
            r#"@RequestMapping("/v1") class Users {
            /** 用户详情 */
            @GetMapping(path=["/user", "/person"])
            fun get() = user
            @PostMapping("/user")
            fun save() = true
        }"#,
        ),
        (
            "orders.controller.ts",
            r#"
            @ApiTags('订单')
            @Controller('store')
            export class OrdersController {
                /** 查看订单 */
                @Get(':id')
                async find() {}
            }
        "#,
        ),
        (
            "express.js",
            r#"
            const books = express.Router();
            app.use('/v2', books);
            // 查询书本
            books.get('/books', list);
            books.route('/items').get(list).post(create);
            // app.get('/fake', bad);
        "#,
        ),
        (
            "main.go",
            r#"
            import "github.com/gin-gonic/gin"
            func register(r *gin.Engine) {
                api := r.Group("/api")
                v1 := api.Group("/v1")
                v1.POST("/order", save)
            }
            // @Summary 保存订单
            // @Tags 下单
            func save(c *gin.Context) {}
        "#,
        ),
        (
            "views.py",
            r#"
            from fastapi import APIRouter
            router = APIRouter(prefix="/users", tags=["用户"])
            app.include_router(router, prefix="/api")
            @router.get("/{id}", summary="用户详情")
            def detail(): pass
            @router.api_route("/state",methods=["POST","PATCH"])
            def state(): pass
            # @router.get("/fake")
        "#,
        ),
        (
            "urls.py",
            r#"from django.urls import path
urlpatterns = [path('goods/<int:id>/', views.goods)]"#,
        ),
        (
            "web.php",
            r#"<?php
            Route::prefix('admin')->group(function () {
                // 账单列表
                Route::get('bills', [BillController::class, 'index']);
            });
        "#,
        ),
        (
            "Users.cs",
            r#"
            [Route("api/[controller]")]
            public class UsersController : ControllerBase {
              /// <summary>用户查询</summary>
              [HttpGet("{id:int}")]
              public ActionResult Get(int id) {}
            }
            var v2 = app.MapGroup("/v2");
            v2.MapPost("/create", Create);
        "#,
        ),
        (
            "api.json",
            r#"{"openapi":"3.1.0","paths":{"/health":{"get":{"tags":["健康"],"summary":"健康检查"}}}}"#,
        ),
        (
            "app.rs",
            r#"// 程序状态
#[get("/status")]
async fn status() {}"#,
        ),
    ] {
        fs::write(dir.path().join(file), code).unwrap();
    }
    let found = discover_workspace_routes(dir.path()).unwrap();
    for (fw, verb, path, title) in [
        (SpringMvc, "GET", "/v1/person", "用户详情"),
        (SpringMvc, "POST", "/v1/user", ""),
        (NestJs, "GET", "/store/:id", "查看订单"),
        (Express, "GET", "/v2/books", "查询书本"),
        (Express, "POST", "/v2/items", ""),
        (Gin, "POST", "/api/v1/order", "保存订单"),
        (FastApi, "GET", "/api/users/{id}", "用户详情"),
        (FastApi, "PATCH", "/api/users/state", ""),
        (Django, "GET", "/goods/{id}/", ""),
        (Laravel, "GET", "/admin/bills", "账单列表"),
        (AspNet, "GET", "/api/Users/{id:int}", "用户查询"),
        (AspNet, "POST", "/v2/create", ""),
        (OpenApi, "GET", "/health", "健康检查"),
        (Actix, "GET", "/status", "程序状态"),
    ] {
        let route = found
            .iter()
            .find(|r| r.framework == fw && r.method.as_str() == verb && r.path == path)
            .unwrap_or_else(|| panic!("缺少 {fw:?} {verb} {path}"));
        assert!(route.line_number > 0);
        if !title.is_empty() {
            assert_eq!(route.summary.as_deref(), Some(title), "{path}");
        }
    }
    assert!(found.iter().all(|r| !r.path.contains("fake")));
}

#[test]
fn mounts_resolve_relative_imports_without_mixing_projects() {
    let dir = tempfile::tempdir().unwrap();
    for (file, text) in [
        (
            "server.ts",
            "import api from './api'; app.use('/v1', api); app.use('/v2', api);",
        ),
        (
            "api.ts",
            "const users = require('./users'); router.use('/users', users);",
        ),
        ("users.ts", "router.get('/:id', show);"),
        (
            "main.py",
            "from .orders import router as orders\napp.include_router(orders, prefix='/v3')",
        ),
        (
            "orders.py",
            "router = APIRouter(prefix='/orders')\n@router.get('/{id}')\ndef fetch(): pass",
        ),
    ] {
        fs::write(dir.path().join(file), text).unwrap();
    }
    let routes = discover_workspace_routes(dir.path()).unwrap();
    let paths: Vec<_> = routes.iter().map(|r| r.path.as_str()).collect();
    assert_eq!(paths, ["/v3/orders/{id}", "/v1/users/:id", "/v2/users/:id"]);
}

#[test]
fn finds_documentation_at_handlers_and_inside_methods() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("shop.ts"),
        r#"
        router.post('/pay', charge);
        /** 发起收款
         * @group 支付
         */
        async function charge(req, res) {}
    "#,
    )
    .unwrap();
    fs::write(
        dir.path().join("shop.py"),
        r#"
@router.post('/stock')
def change_stock():
    # 更新库存
    save()
    "#,
    )
    .unwrap();
    fs::write(
        dir.path().join("shop.rs"),
        r#"
        Router::new().route("/info", get(info));
        /// 店铺信息
        pub async fn info() {}
    "#,
    )
    .unwrap();
    let routes = discover_workspace_routes(dir.path()).unwrap();
    assert_eq!(routes.len(), 3);
    assert_eq!(routes[0].summary.as_deref(), Some("更新库存"));
    assert_eq!(routes[1].summary.as_deref(), Some("店铺信息"));
    assert_eq!(routes[2].summary.as_deref(), Some("发起收款"));
    assert_eq!(routes[2].group.as_deref(), Some("支付"));
}

#[test]
fn adjacent_routes_do_not_share_comments() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("adjacent.js"),
        r#"
        app.get ('/a', first);
        // 用户信息
        app.get('/b', second);
        app.post('/c', () => {
            // 修改用户
            // @group 成员
        });
    "#,
    )
    .unwrap();
    let routes = discover_workspace_routes(dir.path()).unwrap();
    assert_eq!(routes.len(), 3);
    assert_eq!(routes[0].summary, None);
    assert_eq!(routes[1].summary.as_deref(), Some("用户信息"));
    assert_eq!(routes[2].summary.as_deref(), Some("修改用户"));
    assert_eq!(routes[2].group.as_deref(), Some("成员"));
}

#[test]
fn local_nested_routers_keep_multiple_mounts_and_stop_on_cycles() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("v.js"),
        r#"
        app.use('/v1',api);
        app.use('/v2',api);
        api.use('/accounts',users);
        users.get('/all',list);
        x.use('/x',y); y.use('/y',x);
        x.get('/cycle',test);
    "#,
    )
    .unwrap();
    fs::write(
        dir.path().join("v.py"),
        r#"
parent = APIRouter(prefix='/admin')
users = APIRouter(prefix='/users')
app.include_router(parent, prefix='/v1')
app.include_router(parent, prefix='/v2')
parent.include_router(users)
@users.get('/info')
def info(): pass
    "#,
    )
    .unwrap();
    let routes = discover_workspace_routes(dir.path()).unwrap();
    let paths: Vec<_> = routes.iter().map(|r| r.path.as_str()).collect();
    assert_eq!(
        paths,
        [
            "/v1/accounts/all",
            "/v2/accounts/all",
            "/cycle",
            "/v1/admin/users/info",
            "/v2/admin/users/info"
        ]
    );
}

#[test]
fn ast_resolves_dtos_constants_and_rebuilds_changed_dependencies() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("api.ts"),
        r#"
const PATH = '/alive';
router.get(PATH, health);
const example = "app.get('/ignored', handler)";
@Controller('v1')
class PayController {
  @Post('pay')
  charge(@Body() order: Order): Promise<Receipt> { throw Error(); }
}
interface Order { sku: string; qty?: number; }
interface Receipt { id: number; }
"#,
    )
    .unwrap();
    fs::write(root.join("Items.java"),r#"
@RestController class Items {
    @PostMapping("/items")
    public Reply add(@RequestBody CreateItem body, @RequestParam("name") String item) { return null; }
}
class Reply { private Long id; }"#).unwrap();
    fs::write(
        root.join("CreateItem.java"),
        "class CreateItem { @NotBlank private String name; }",
    )
    .unwrap();
    fs::write(
        root.join("views.py"),
        r#"
class Form(BaseModel):
    count: int
    tag: str = ""
URL = "/product"
@router.post(URL)
def publish(form: Form) -> Form:
    return form
"#,
    )
    .unwrap();
    fs::write(
        root.join("example.js"),
        "const PATH = '/version'; app.get(PATH, version);",
    )
    .unwrap();
    fs::write(root.join("bad.js"), [0xff]).unwrap();
    let mut index = super::RouteIndex::default();
    let first = index.scan(root).unwrap();
    assert_eq!(first.stats.skipped, 1);
    assert_eq!(first.stats.parsed, 5);
    assert_eq!(first.routes.len(), 5);
    let contract = |path: &str| &first.routes.iter().find(|(r, _)| r.path == path).unwrap().1;
    assert_eq!(contract("/items").request_fields[0].required, Some(true));
    assert_eq!(contract("/items").params[1].name, "name");
    assert_eq!(contract("/items").response_fields[0].name, "id");
    assert_eq!(contract("/product").request_fields[1].required, Some(false));
    assert_eq!(contract("/v1/pay").request_fields[1].required, Some(false));
    assert_eq!(contract("/v1/pay").response_fields[0].name, "id");
    assert_eq!(index.scan(root).unwrap().stats.reused, 5);
    fs::write(
        root.join("CreateItem.java"),
        "class CreateItem { private String title; }",
    )
    .unwrap();
    fs::remove_file(root.join("example.js")).unwrap();
    let second = index.scan(root).unwrap();
    assert_eq!(second.stats.reused, 3);
    assert_eq!(second.routes.len(), 4);
    assert_eq!(
        second
            .routes
            .iter()
            .find(|(r, _)| r.path == "/items")
            .unwrap()
            .1
            .request_fields[0]
            .name,
        "title"
    );
}

#[test]
#[ignore = "按需检查外部样本目录"]
fn benchmark_local_workspace() {
    let root = std::env::var("RIFFWAVE_SCAN_ROOT").unwrap();
    let mut index = super::RouteIndex::default();
    for _ in 0..2 {
        let report = index.scan(std::path::Path::new(&root)).unwrap();
        println!("{} routes / {} request models / {} response models / {} reused / {} files / {} ms / {} warnings",report.routes.len(),report.routes.iter().filter(|(_,c)|!c.request_fields.is_empty()).count(),report.routes.iter().filter(|(_,c)|!c.response_fields.is_empty()).count(),report.stats.reused,report.stats.files,report.stats.elapsed_ms,report.stats.warnings);
    }
}
