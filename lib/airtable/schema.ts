import "server-only";

/**
 * Fuente única de verdad de IDs de Airtable.
 *
 * Base: appxGhn6qLbmWvMke. El ID de la base se lee siempre de la variable de
 * entorno AIRTABLE_BASE_ID (ver lib/env.ts); acá queda solo como referencia.
 *
 * Reglas:
 * - Siempre se usan IDs de tabla y de campo, nunca nombres.
 * - Lecturas con `returnFieldsByFieldId=true`; escrituras por ID de campo.
 * - `name` es solo documentación: no se usa para hablar con la API.
 */

export const TABLES = {
  parametros: {
    id: "tblWE27A6zUHZ9J0m",
    name: "Parámetros",
    fields: {
      concepto: "fldy0HInUu6A3sM5l",
      valor: "fld1ssjTyPU1S335e",
      descripcion: "fldP7mTmahfGZZHLE",
    },
  },

  usuarios: {
    id: "tblzdplcR97Ltj6vi",
    name: "Usuarios",
    fields: {
      nombre: "fldB9W48Cav5XRObU",
      email: "fld6Opt1EZhun7vKN",
      /** singleSelect: ver `choices.rol` */
      rol: "fld3aCCODi0smvQQG",
      /** singleSelect: ver `choices.estado` */
      estado: "fldrlPu1qQZVtTjKw",
      sigla: "fldPQ8WcmyMJqJOXl",
      /** Nunca se devuelve a nadie. */
      passwordHash: "fldbKH5lVR1bEpfqV",
      /** checkbox */
      debeCambiarPassword: "fldTuOm2vDwBhiGBB",
      /** dateTime, tz America/Argentina/Buenos_Aires */
      ultimoAcceso: "fldtFbRLT9bP0cula",
      /** link → Socios */
      socio: "fldJXvRBnv4cwWe4B",
      /** link → Proyectos */
      proyectosAsignados: "fldA6Oox4hltXgIdr",
      /** Link inverso "Horas" (Horas.colaborador). Solo lectura: nunca se escribe. */
      horasReverse: "fld1nrDsbGZcps9My",
      /** Link inverso "Horas 2" (Horas.cargadoPor). Solo lectura: nunca se escribe. */
      horas2Reverse: "fldF1Kkuo2a3Y3mtp",
      /** Link inverso "Sincronizaciones ARCA" (Sincronizaciones ARCA.usuario). Solo lectura: nunca se escribe. */
      sincronizacionesArca: "fldwwjuqd2KHiql2y",
      /** Link inverso "Comprobantes emitidos" (Comprobantes emitidos.usuario, CC-F5-10). Solo lectura. */
      comprobantesEmitidos: "fldDTuXZGNhrVEiKa",
    },
    choices: {
      rol: ["Admin", "Empleado", "Cliente"],
      estado: ["Activo", "Inactivo"],
    },
  },

  socios: {
    id: "tblycySINMIvUjvs3",
    name: "Socios",
    fields: {
      sigla: "fldZJlMAzE5iEKM8H",
      nombre: "fldw5I8dKZqnBNYBN",
      /** percent: la API devuelve un decimal (0.5 = 50 %) */
      porcentajeRetiros: "fldF1vdh3Fnc9ikfd",
      /** Link inverso (solo lectura): Usuarios.socio. */
      usuarios: "fldCtk8E0nQ9uzjNX",
      /** Link inverso (solo lectura): Compras.imputar a socio. */
      compras: "fldw8DkZohIFwAgYz",
      /** Link inverso (solo lectura): Tesorería.socio. */
      tesoreria: "fldSHwsvCIPzZ34ud",
    },
  },

  unidadesNegocio: {
    id: "tbltfxKFotqMD7xDq",
    name: "Unidades de negocio",
    fields: {
      nombre: "fldfvpNzag1AioI1v",
      /** Link inverso (solo lectura): Proyectos.unidadNegocio. */
      proyectos: "fldgCDhb3F01NCz4l",
      /** Link inverso (solo lectura): Ventas.unidad de negocio. */
      ventas: "fld4csMflNzYGAg7B",
      /** Link inverso (solo lectura): Compras.unidad de negocio. */
      compras: "fldaxfL91AtohiLrU",
      /** Link inverso «Líneas de asiento» (Líneas de asiento.UN, CC-F6-02a). Contable: solo Admin; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      lineasDeAsiento: "fldEpwmqtLazTtFZd",
    },
  },

  categorias: {
    id: "tblfYPKA1jHzQZLSP",
    name: "Categorías",
    fields: {
      nombre: "fldrrQBjmbYNbd2TG",
      /** singleSelect: ver `choices.tipo` */
      tipo: "fldNyFuZJLvR0RZeD",
      requiereProyecto: "fldtPBOw0KCG3Z9mI",
      /** Link inverso (solo lectura): Tipos de operación.categoriaPorDefecto. */
      tiposOperacion: "fldQiaXj3UFOTDafD",
      /** Link inverso (solo lectura): Ventas.categoría. */
      ventas: "fldjjumvQVqxV3s9d",
      /** Link inverso (solo lectura): Compras.categoría. */
      compras: "fldcuTHJLAiGOB1TT",
      /** Link inverso (solo lectura): Tesorería.categoría. */
      tesoreria: "fld14ttxfT8RWfUYY",
      /** Link inverso (solo lectura): Proveedores.categoriaPorDefecto. */
      proveedores: "fldq0YnGo38FlM29R",
    },
    choices: {
      tipo: ["Ingreso", "Gasto"],
    },
  },

  cuentas: {
    id: "tbla1ygaoXgfJA7j2",
    name: "Cuentas",
    fields: {
      nombre: "fldUGepFxAq2zlB3s",
      /** singleSelect: ver `choices.moneda` */
      moneda: "fldj38B1Ne4xB44Bv",
      banco: "fld3vS2NtrqtsJftI",
      cbu: "fld2oEUBfMUTe0BWE",
      saldoInicial: "fldpJvKGcj1KnlY67",
      fechaSaldoInicial: "fld2IlAnqu22wDyjp",
      /** Link inverso (solo lectura): Tesorería.cuenta. */
      tesoreria: "fldJemNAUfadsTYdf",
    },
    choices: {
      moneda: ["ARS", "USD"],
    },
  },

  tiposComprobante: {
    id: "tblVedAvNV3s7XoT9",
    name: "Tipos de comprobante",
    fields: {
      codigo: "fldvcpVg1SQHxQPnc",
      descripcion: "fld9ckJyxqUv1zun2",
      signo: "fld8Ihuj2aDa7CdDu",
      /** Link inverso (solo lectura): Ventas.tipo comprobante. */
      ventas: "fldxRBIM7G1WK0mII",
      /** Link inverso (solo lectura): Compras.tipo comprobante. */
      compras: "fldFz7UCDUUTmu9lO",
    },
  },

  clientes: {
    id: "tblsf0Wa09QVk3vvR",
    name: "Clientes",
    fields: {
      nombre: "fldlLmQ2W5WaHRep7",
      sigla: "fldJy8yFjznzVa0jM",
      /** singleSelect: ver `choices.estado` */
      estado: "fldlwurARTXHY6h34",
      cuit: "fldRVRZbVfkqhzBL9",
      /** singleSelect: ver `choices.condicionIva` */
      condicionIva: "fldFYNOAP6B5y0ig5",
      contacto: "fldZk2JMY3D20EXfb",
      telefono: "fldWiDGoAIapY06kH",
      mail: "fldhp5lVafjdAsdFB",
      observaciones: "fldzUhgXEDxvv89aY",
      /** Link inverso (solo lectura): Proyectos.cliente. */
      proyectos: "fldEu1ghFqF8jtVMM",
      /** Link inverso (solo lectura): Ventas.cliente. */
      ventas: "fldP7WVJnruka9dt5",
      /** Link inverso (solo lectura): Tesorería.cliente. */
      tesoreria: "fldfq5DMOJLuKAXop",
      /**
       * Link inverso "Leads" (Leads.cliente, CC-F4-06). Solo lectura: el ABM de Clientes no
       * lo lee, no lo muestra ni lo escribe, y no bloquea el borrado (no está en REFERENCE_FIELDS).
       */
      leads: "fldVOksrSGDYTcIaw",
      /** Razón social para la factura electrónica (CC-F5-10). */
      razonSocial: "fldbwBOyoKq5tzKf0",
      /** Domicilio comercial para la factura electrónica (CC-F5-10). */
      domicilioComercial: "fldocW1udVBgSf8v3",
      /** Link inverso "Comprobantes emitidos" (Comprobantes emitidos.cliente, CC-F5-10). Solo lectura; bloquea el borrado. */
      comprobantesEmitidos: "fldrPkv9FS40Vwlqt",
      /** Link inverso «Líneas de asiento» (Líneas de asiento.Cliente, CC-F6-02a). Contable: solo Admin; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      lineasDeAsiento: "fldCT65PToMPRkXMl",
    },
    choices: {
      estado: ["Activo", "Inactivo"],
      condicionIva: [
        "Responsable Inscripto",
        "Monotributista",
        "Exento",
        "Consumidor Final",
        "Cliente del Exterior",
      ],
    },
  },

  tiposOperacion: {
    id: "tblzYxYE2AGEwiLQS",
    name: "Tipos de operación",
    fields: {
      nombre: "fldg6kM5c0ybOX25y",
      /** singleSelect: ver `choices.movimiento` */
      movimiento: "fldIecrTCnrw53JdH",
      sumaAResultados: "fld2iVGq9Vq36VdZT",
      /** link → Categorías */
      categoriaPorDefecto: "fld0mDUthxRN7JyjI",
      pideClienteProveedor: "fldLXNYk1keAGueCV",
      esDeSocio: "fldq509hY3qgc3VpH",
      /** Link inverso (solo lectura): Tesorería.tipo de operación. */
      tesoreria: "fldeQasfm66TayGIJ",
    },
    choices: {
      movimiento: ["Cobranza", "Pago", "Ambos"],
    },
  },

  proyectos: {
    id: "tblzEUTnTydUUGHnx",
    name: "Proyectos",
    fields: {
      codigo: "fldmEes9LznGb5Dsw",
      nombreCorto: "fldn8SZM7IHWEfkVv",
      /** link → Clientes */
      cliente: "fldOdWCFWFotX4Xm2",
      /** link → Unidades de negocio */
      unidadNegocio: "fldIsN2ja2e11PXtS",
      /** singleSelect: ver `choices.monedaValorHora` */
      monedaValorHora: "fldKih9lOF7HqwG8C",
      valorHora: "fldBCn8fontl0WJKL",
      /** singleSelect: ver `choices.estado` */
      estado: "fldOYbUskhrqwkVCn",
      descripcion: "fldwIsCSOB486kRue",
      /** Link inverso de Usuarios.proyectosAsignados. Solo lectura. */
      usuarios: "fldX6jchng6G6l1ni",
      /** Link inverso (solo lectura): Ventas.proyecto. */
      ventas: "fldDhArTXATCLna3Q",
      /** Link inverso (solo lectura): Compras.proyecto. */
      compras: "fldcyBqMayWdN3TXv",
      /** Link inverso (solo lectura): Horas.proyecto. */
      horas: "fldAuFs9t1ZXiScGp",
      /** Link inverso «Líneas de asiento» (Líneas de asiento.Proyecto, CC-F6-02a). Contable: solo Admin; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      lineasDeAsiento: "fldirwfs1L3tf48yM",
    },
    choices: {
      monedaValorHora: ["ARS", "USD"],
      estado: ["Activo", "Cerrado"],
    },
  },

  proveedores: {
    id: "tblSCTjxBljFohYij",
    name: "Proveedores",
    fields: {
      nombre: "fld4dukOxE3bYNhui",
      cuit: "fldfEmnv5tohJncdz",
      /** singleSelect: ver `choices.condicionIva` */
      condicionIva: "fld05WsM1PQgeynLR",
      contacto: "fld6gK18VqstLE5VU",
      telefono: "fldhNJNguRneWPKdM",
      mail: "fldNgiOzDLaiOEJi1",
      /** link → Categorías */
      categoriaPorDefecto: "fldOT6WXx9NiywG4K",
      observaciones: "fldop7yLAdmlChdl5",
      /** Link inverso (solo lectura): Compras.proveedor. */
      compras: "fldoVdDyGjRq8kakf",
      /** Link inverso (solo lectura): Tesorería.proveedor. */
      tesoreria: "fldqI92QpqZ9FJXCx",
      /** Link inverso «Líneas de asiento» (Líneas de asiento.Proveedor, CC-F6-02a). Contable: solo Admin; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      lineasDeAsiento: "fldTFazXV6dTKndNc",
    },
    choices: {
      condicionIva: [
        "Responsable Inscripto",
        "Monotributista",
        "Exento",
        "Consumidor Final",
        "Proveedor del Exterior",
      ],
    },
  },

  /**
   * Ventas: base ARCA «Mis Comprobantes Emitidos». Las columnas ARCA se guardan tal
   * cual (importes en la moneda del comprobante); los importes en pesos los calcula
   * solo la app (lib/ventas-compras).
   */
  ventas: {
    id: "tbl1N4iLAHBLwycxx",
    name: "Ventas",
    fields: {
      /** primario; Código|Punto de venta|Número desde|Doc. receptor (lo arma la app) */
      claveArca: "fld3k1AovUYvNzhxD",
      fecha: "fldvUp2yuuyGrHxBc",
      /** texto tal cual ARCA (p. ej. "11 - Factura C") */
      tipo: "fldVdoj1A1JhT1x28",
      /** link → Tipos de comprobante */
      tipoComprobante: "fldejKodGxi8XKTIO",
      puntoVenta: "fldmJOhFtxpWnNaJy",
      numeroDesde: "fldrZn9gyTaYdwIKl",
      numeroHasta: "fldanzWK2Q9fts1JY",
      codAutorizacion: "fld8Sd22J9cGYyOt1",
      tipoDocReceptor: "fldDCG88cBMmETEOq",
      nroDocReceptor: "fldvaHVYaFz1onwyc",
      denominacionReceptor: "fldfe2yZx9y5oJ2uS",
      tipoCambio: "fldDBpbQcgnwsGTpu",
      moneda: "flddhFebZnTRjUK7s",
      netoGravIva0: "fldQgk5YMv7LiIOji",
      iva25: "fldu1DIhHKtPKw9uU",
      netoGravIva25: "fldiOhylOH8al3jiq",
      iva5: "fld8YjelGljKqHjHG",
      netoGravIva5: "fldoUfaZ1P2Ea6ljL",
      iva105: "fldODc03g84bQXlfy",
      netoGravIva105: "fld6rOvVr5JliiHQR",
      iva21: "fldeUaAGhHRWB77KE",
      netoGravIva21: "fldGJMO7KnqTuHhJR",
      iva27: "fld6De3upC5kq8MnI",
      netoGravIva27: "flddDMatUea5JCYLh",
      netoGravadoTotal: "fldgdm2Si4SZ1JStJ",
      netoNoGravado: "fld8q1f9W1bqnRgPd",
      opExentas: "fldJyC5OLxSs9cZzH",
      otrosTributos: "fldiedaMi2n9WVs6e",
      totalIva: "fldrJMyTYKr8bWnZS",
      impTotal: "fldc2eEjO9pATwMPi",
      /** date; vacío = mes de Fecha (valor efectivo calculado por la app) */
      mesDevengado: "fldNNsRbkHvR5tq3q",
      /** link → Proyectos */
      proyecto: "fldW248MTOEe9h3Il",
      /** link → Unidades de negocio; vacío = la del proyecto */
      unidadNegocio: "fld1Y6FyovvBvRxKu",
      /** link → Categorías; vacío = Parámetro «Categoría por defecto en Ventas» */
      categoria: "fldnhEupCnutCMdpR",
      /** link → Clientes; del proyecto o por CUIT (lo setea la app) */
      cliente: "fldqeqrBsP8fG7erx",
      observaciones: "fld0RYRhVnGh7Ss9l",
      /** Link inverso "Comprobantes emitidos" (Comprobantes emitidos.venta, CC-F5-10). Solo lectura; bloquea el borrado. */
      comprobantesEmitidos: "fldbdsNyDkkGYUCuh",
      /** Link inverso «Asientos» (Asientos.Venta, CC-F6-02a). Contable: solo Admin; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      asientos: "fldjfZxntTSkj4emy",
      /** Link inverso «Aplicaciones» (Aplicaciones.Venta, CC-F6-02a). Contable: solo Admin; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      aplicaciones: "fld9q0rcp0G6its7d",
      /**
       * «Categoría cuenta» (CC-F6-04a, `setup:ventas-contabilidad`): link → Plan de cuentas (rubro 4). En la UI
       * se llamará «Categoría» (04b). Multi-link en Airtable: una o ninguna cuenta por regla de la app.
       * Contable (CONTABLE_LINK_FIELDS): solo Admin; hoy nadie lo lee ni lo escribe fuera de lib/contabilidad.
       */
      categoriaCuenta: "fldGfrujDX9bAKuxF",
      /** «Cuenta Otros Tributos» (CC-F6-04a): link → Plan de cuentas (2.1.3.xx). Igual que «Categoría cuenta». */
      cuentaOtrosTributos: "fldAGuFW4VyTYr951",
    },
  },

  /** Compras: base ARCA «Mis Comprobantes Recibidos». Si se imputa a socio, no resta en resultados. */
  compras: {
    id: "tblXQTrJEaptAPR0i",
    name: "Compras",
    fields: {
      /** primario; Código|Punto de venta|Número desde|Doc. emisor (lo arma la app) */
      claveArca: "fldC6kp7s2tcmfRkk",
      fecha: "fldCLLr2HV7EP5rKN",
      tipo: "flddluHHhuEqqB7JB",
      /** link → Tipos de comprobante */
      tipoComprobante: "fldDLiz1w3t5F3ftX",
      puntoVenta: "fldCRal8mJr1zHuJI",
      numeroDesde: "fldiqxKBru0PqNZiy",
      numeroHasta: "fldEZTIfNh6eWfOJn",
      codAutorizacion: "fld8euUldC2q0ljai",
      tipoDocEmisor: "fld7vxIXRi9iL2lTB",
      nroDocEmisor: "fldIjukZxAJipjuW2",
      denominacionEmisor: "fldYzaGcRmMcWXgRD",
      tipoDocReceptor: "fldQuSNMpwSt5KVQv",
      nroDocReceptor: "fldR9hAHx75UkFR4d",
      tipoCambio: "fldPAD8KL6D4zilcN",
      moneda: "fldTWxVIE9nQc1gng",
      netoGravIva0: "fldoGGDea1Zm7Nexw",
      iva25: "fldJdAy1oKePtNTCn",
      netoGravIva25: "fldb7YdGm7ALhcMtF",
      iva5: "fldgRDiexSHVce2EE",
      netoGravIva5: "fldB3S8opDHxHkf8B",
      iva105: "fld5ojx45b3f7LE6J",
      netoGravIva105: "fldyiGgtKnVE2S7qa",
      iva21: "fldIGiscOwbO5flBR",
      netoGravIva21: "fldpNLuQ0s5iYbqP8",
      iva27: "fld9oDaOoJNq4NyYq",
      netoGravIva27: "fldxo0SmXuDQLItsR",
      netoGravadoTotal: "flddHkxt2m9xiEgmm",
      netoNoGravado: "fldpgjE82ZCi4Quau",
      opExentas: "fldPJIGBDOfOHqkt1",
      otrosTributos: "fldWjJPFNi4nYZMyt",
      totalIva: "fldKE5bTpS9TZIEXH",
      impTotal: "fldrpPdqNFtRbmZFQ",
      mesDevengado: "fld32byPKTSmGoEjN",
      /** link → Proyectos */
      proyecto: "fld5Qvvh6I8DIjC5f",
      /** link → Unidades de negocio; vacío = la del proyecto */
      unidadNegocio: "fldv3rWNSWyuj711h",
      /** link → Categorías; al importar, la Categoría por defecto del proveedor */
      categoria: "fldIa5yWN9KPgR6Oy",
      /** link → Socios; gasto particular: no resta en resultados */
      socio: "fldzaosyE1rhorV2Q",
      observaciones: "fldgUTLTZwcWuLWpw",
      /** link → Proveedores; por CUIT (Nro. Doc. Emisor), lo setea la app */
      proveedor: "fldc2aAKhaT2ipH72",
      /** Link inverso «Asientos» (Asientos.Compra, CC-F6-02a). Contable: solo Admin; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      asientos: "fldMRf1mzlH1WxOL2",
      /** Link inverso «Aplicaciones» (Aplicaciones.Compra, CC-F6-02a). Contable: solo Admin; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      aplicaciones: "fldP0d0SCyfI7jdHb",
      /**
       * «Categoría cuenta» (CC-F6-05a, `setup:compras-contabilidad`): link → Plan de cuentas (rubro 5, 1.2.x o
       * 1.1.4.02). Multi-link en Airtable: una o ninguna cuenta por regla de la app. Contable
       * (CONTABLE_LINK_FIELDS): solo Admin; hoy nadie lo lee ni lo escribe fuera de lib/contabilidad (05b/05c).
       */
      categoriaCuenta: "fldSyxmBhB3qUwHH3",
      /** «Forma de pago» (CC-F6-05a): link → Plan de cuentas (1.1.1.xx, 2.1.1.01 o 2.1.1.03). Igual que «Categoría cuenta». */
      formaDePago: "fldTsK2hm64mNVwxt",
      /** «Cuenta Otros Tributos» (CC-F6-05a): link → Plan de cuentas (1.1.3.xx). Igual que «Categoría cuenta». */
      cuentaOtrosTributos: "fldmjar1XDraah8sG",
      /**
       * «Asignación» (CC-F6-05a): singleSelect, ver `choices.asignacion`. A quién se asigna la compra; nunca
       * cambia el asiento. Sin valor en los registros existentes; reemplazará a «Imputar a socio» (F6-10).
       * Solo Admin (RESTRICTED_FIELDS). Todavía no lo lee ni lo escribe ningún flujo.
       */
      asignacion: "fldBol0oq0Xak89IV",
    },
    choices: {
      asignacion: ["Corporativo", "SK", "LR"],
    },
  },

  /**
   * Tesorería: un registro por movimiento. Importe siempre positivo en la moneda de
   * la cuenta; Movimiento dice si entra o sale. Transferencia propia = 2 registros
   * con el mismo `transferencia`. Los importes en pesos los calcula la app
   * (lib/tesoreria).
   */
  tesoreria: {
    id: "tblsY1CLYlxflED9i",
    name: "Tesorería",
    fields: {
      /** autoNumber (solo lectura) */
      numero: "fldGe8qHxAgDgYXrF",
      fecha: "fldc7jXYNIgnqksoZ",
      /** link → Cuentas */
      cuenta: "fld8ZSqPwVKATiqxo",
      /** singleSelect: ver `choices.movimiento` */
      movimiento: "fldn2UYmCYLK2XQkN",
      /** positivo, en moneda de la cuenta */
      importe: "fldXjxzE9xg5qUOYt",
      /** link → Tipos de operación */
      tipoOperacion: "fldHtCpTpvokA9cfS",
      /** link → Clientes (cobranzas) */
      cliente: "fldSYDruIvvhN88R8",
      /** link → Proveedores (pagos) */
      proveedor: "fldwOJRMYaQp5At5N",
      /** singleSelect S|N; vacío = según el tipo de operación */
      sumaResultados: "fldLINpRMzwIZrPQU",
      /** link → Categorías; vacío = la del tipo de operación */
      categoria: "fldCtxdyd5br1XqWt",
      /** link → Socios */
      socio: "fldHrsLSVn1vzdmun",
      /** solo cuentas en USD; hasta 4 decimales */
      tipoCambio: "fldeI59QpM9rx0ucU",
      descripcion: "fldiiy3Ff9kkrpnFb",
      /** ID compartido por los 2 registros de una transferencia propia (lo escribe la app) */
      transferencia: "fldx7UFCK79B1XzIr",
      /** Link inverso «Asientos» (Asientos.Tesorería, CC-F6-02a). Contable: solo Admin; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      asientos: "fldQhDpa3csMBj0ex",
      /** Link inverso «Aplicaciones» (Aplicaciones.Movimiento de Tesorería, CC-F6-02a). Contable: solo Admin; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      aplicaciones: "fldhWjbS4209laMM6",
      /** singleSelect: ver `choices.tipoContable` (CC-F6-06a). Contable: solo Admin; todavía nadie lo lee ni lo escribe. */
      tipoContable: "fldNOIs8LOPsQNVkp",
      /** number, 4 decimales: «TC asignado» (CC-F6-06a). Contable: igual que `tipoContable`. */
      tcAsignado: "fldSfQsa6bAWncvWc",
      /** link → Plan de cuentas, uno o ninguno por regla de la app (CC-F6-06a); convive con `cuenta` hasta F6-10. Contable (CONTABLE_LINK_FIELDS). */
      cuentaContable: "fldYGfxcBWmnIU59X",
    },
    choices: {
      movimiento: ["Cobranza", "Pago"],
      sumaResultados: ["S", "N"],
      tipoContable: ["Cobranza", "Pago a proveedores", "Otros"],
    },
  },

  horas: {
    id: "tblpeUSIYD7BFlGQU",
    name: "Horas",
    fields: {
      /** autoNumber */
      numero: "fld71Jp88DZeeCWIB",
      /** date (AAAA-MM-DD) */
      fecha: "fldLi8iQs4y3CEIAg",
      /** link → Usuarios */
      colaborador: "fldopofFaNcWPQJQ5",
      /** link → Proyectos */
      proyecto: "fldCSwGlmGvGGCu6r",
      tarea: "fld5crg5KKnsYcpUE",
      /** duration: segundos enteros desde las 00:00 */
      horaDesde: "fldEfi5mdhe9mECYy",
      /** duration: segundos enteros desde las 00:00 */
      horaHasta: "fldx8auE74Glu8CJl",
      facturable: "fldXXGI9Udo683Uef",
      /** date */
      mesAFacturar: "fldPEfmYeYcbQeVhD",
      /** createdTime */
      creado: "fldJBZYpRBvDMWhdO",
      /** link → Usuarios */
      cargadoPor: "fldM3DuGsdg5ziNFU",
      /**
       * singleSelect (CC-F4-08): ver `choices.estadoFacturacion`. Vacío = Pendiente. Solo lo
       * escribe el Admin; nunca se devuelve a un Empleado (RESTRICTED_FIELDS).
       */
      estadoFacturacion: "fld3m3N7B9Jz6JCfu",
      /**
       * Link inverso "Comprobantes emitidos" (Comprobantes emitidos.horas, CC-F5-10; solo Producción).
       * Solo lectura; una hora facturada no se borra.
       */
      comprobantesEmitidos: "fldqym1HPF6P77lhe",
    },
    choices: {
      estadoFacturacion: ["Pendiente", "Facturada", "Pagada"],
    },
  },

  /**
   * Leads (CC-F4-06, solo Admin): misma estructura que el CRM de Kairos. Un lead pasa a
   * Clientes con «Pasar a cliente» (lib/leads/server/service.ts): queda Tipo = Cliente y
   * Cliente = el cliente creado, y desde ahí solo se puede borrar.
   */
  leads: {
    id: "tblZfsKxIckVSNRlV",
    name: "Leads",
    fields: {
      /** primario */
      nombre: "fldq8J1WaUiMl8fqI",
      /** singleSelect: ver `choices.tipo` («Cliente» solo lo escribe la conversión) */
      tipo: "fld7viUkRfGwaX33E",
      /** singleSelect: ver `choices.status` */
      status: "fld5p3RK5G0JJxmqQ",
      /** multilineText */
      proyecto: "fldFQ1KhgW7hsA3jn",
      contacto: "fldMLW6VEoRzUU6wV",
      /** phoneNumber */
      telefono: "fldlYSdtbQtmK1HSh",
      /** email */
      mail: "fldTbo0itAwTsTtg4",
      /** singleSelect: ver `choices.origen` */
      origen: "fldlyIddv6yB5T30F",
      referidoPor: "fldeX0DEHzLbqvRZ3",
      /** multilineText */
      comentarios: "fldfA6NoqDF0xFVnc",
      ventas: "fldjpJHz4Tr8mKfkw",
      cobranzas: "fldHdujd5mywXj8Ys",
      ventasSrl: "flddA1ngmH2SjYLEa",
      cobranzasSrl: "fld1T55CjnHNX8AAd",
      /** link → Clientes: el cliente creado por la conversión. Solo lo escribe la conversión. */
      cliente: "fldqfK9S27C6ZsqXa",
    },
    choices: {
      tipo: ["Cliente", "Lead", "Ex Cliente", "Frío", "Partnership"],
      status: ["Activo", "Concluido"],
      origen: ["F&F", "Referidos", "Orgánico"],
    },
  },

  /**
   * Registro de intentos de login para bloqueo temporal. Lo escribe sólo el servidor.
   * Nunca se guardan contraseñas ni hashes acá. Creada con scripts/setup-intentos-login.mjs.
   */
  intentosLogin: {
    id: "tblTog0yzQMn9oQyb",
    name: "Intentos de login",
    fields: {
      /** primario; email normalizado (trim + minúsculas) */
      email: "fldpiSBeXKuyf0tFK",
      ip: "fld88TsM7298108GB",
      /** singleSelect: ver `choices.resultado` */
      resultado: "fldJN0vlohIeJH3Ie",
      /** dateTime ISO 24 h, tz America/Argentina/Buenos_Aires; la setea el servidor */
      fecha: "fld1AfVFZryzFDMUF",
    },
    choices: {
      resultado: ["Fallido", "Exitoso", "Bloqueado"],
    },
  },

  /**
   * Registro de sincronizaciones con ARCA vía Afip SDK (CC-F5-03). Lo escribe sólo el servidor
   * (lib/arca/server/sync-log.ts). Nunca guarda la CUIT de la empresa, el usuario de ARCA ni la
   * clave fiscal. Creada con scripts/setup-sincronizaciones-arca.mjs.
   */
  sincronizacionesArca: {
    id: "tblxWFfPyzwSgggpc",
    name: "Sincronizaciones ARCA",
    fields: {
      /** primario; «Ventas · 01/10/2026–31/10/2026 · <inicio>» (lo arma el servidor) */
      sincronizacion: "fld9mO1hWVwyHA8N2",
      /** singleSelect: ver `choices.tipo` */
      tipo: "fldu3O9rDTSJjkNep",
      /** date */
      desde: "fldOZhYxHpUPtjefk",
      /** date */
      hasta: "fldAIo7WRk42WG6RQ",
      /** link → Usuarios (el Admin que sincronizó) */
      usuario: "fldpOLrAbBbfJwBDA",
      /** ID del job de Afip SDK */
      jobId: "fldqSZ0M7ZRFqyeEj",
      /** singleSelect: ver `choices.estado` */
      estado: "fldOfCI7wvRG8A85K",
      leidas: "fldeurrkAcZ0g6ATv",
      nuevas: "fld7f7OHAx6VLx347",
      yaImportadas: "fldwpqzmGIBp1AJBP",
      duplicadas: "fldxTdmGWIzjelyxb",
      conError: "fldS79L1m1ZqWZmMp",
      importadas: "fldAgINFf3t2N4QiX",
      /** multilineText: motivo del error o diagnóstico (nunca credenciales) */
      mensaje: "fldV9KnsDxQK8PS6H",
      /** dateTime ISO, tz America/Argentina/Buenos_Aires; la setea el servidor */
      iniciada: "fldARG2tt9Aw17dzz",
      /** dateTime ISO; la setea el servidor */
      finalizada: "fldATZOp7UrEstxl2",
    },
    choices: {
      tipo: ["Ventas", "Compras"],
      estado: ["En proceso", "Lista para revisar", "Importada", "Error", "Vencida"],
    },
  },

  /**
   * Comprobantes emitidos (CC-F5-10): facturas electrónicas emitidas desde la app (WSFE vía
   * Afip SDK). Lo escribe solo el servidor; nunca guarda certificados, claves ni tokens. El PDF
   * se arma siempre desde `datos` (snapshot JSON de lo enviado), nunca de Clientes/Parámetros.
   * Crea: scripts/setup-comprobantes-emitidos.mjs (`--verify`).
   */
  comprobantesEmitidos: {
    id: "tbllqb380hkGEuJTc",
    name: "Comprobantes emitidos",
    fields: {
      /** primario; «FA 00001-00000003 · <cliente> · 10/2026 · Homologación» (lo arma el servidor) */
      comprobante: "fldqyxxx8MOu7TprO",
      /** singleSelect: ver `choices.tipo` */
      tipo: "fldHQrKQMRD6CO1yL",
      /** singleSelect: ver `choices.ambiente` */
      ambiente: "fldbnVSnqtV1KNKUy",
      /** singleSelect: ver `choices.estado` */
      estado: "fldxmmCRvEjGboEAj",
      /** link → Clientes */
      cliente: "flde5XCgz4Z9ouGqA",
      /** date: primer día del mes facturado */
      mes: "fld73zZyxshCcixKX",
      /** link → Usuarios (el Admin que emitió) */
      usuario: "fldvZXrtqrnvjBW5m",
      puntoVenta: "fldL3L9PNf7UOTuTB",
      numero: "fldtFqTuNQ3GOxgQH",
      cae: "fldOw8ByIUg1VVNqJ",
      /** date */
      vencimientoCae: "fldmbxigXgoJvSxlf",
      /** date */
      fechaEmision: "fldgQPcn3u4g87EhC",
      /** date */
      vencimientoPago: "fld6mV8S8zmBxwzjV",
      neto: "fldEqJvgTq8pk5rjA",
      iva: "fldhORaNrc7mGi1Ph",
      total: "fldB2wweScW1Jntfe",
      /** tasa (0,21) */
      alicuota: "fldC4iWc1YAymxxvR",
      /** link → Horas (solo Producción) */
      horas: "fldVg1FkawaqAgJib",
      /** link → Ventas (solo Producción) */
      venta: "flduYTNuGjWktalxx",
      /** link → Comprobantes emitidos (la factura que corrige una Nota de Crédito) */
      comprobanteAsociado: "fldE5r0BTL4I2HfFl",
      /** Link inverso de comprobanteAsociado ("Corregido por"). Solo lectura. */
      corregidoPor: "fldiOSxeJGHCLN7MJ",
      /** multilineText: snapshot JSON (emisor y receptor enviados, detalle, importes, fechas, IDs de horas, CAE) */
      datos: "fldAonZC8nOiaV2JW",
      /**
       * Solo Producción (CC-F5-12): claveArca(1, PV, Número, CUIT), la misma de la Venta. Se escribe al
       * autorizar; bloquea borrar esa Venta aunque el link todavía no exista. Homologación: vacía.
       */
      claveArca: "fldzRsZE8m0pggdQk",
      /** multilineText: motivo de un rechazo o estado (nunca bodies ni secretos) */
      mensaje: "fldeFpwGJnL3PuAcR",
      /** dateTime ISO, tz America/Argentina/Buenos_Aires */
      iniciado: "fldAAO1RZT7oNFjhe",
      /** dateTime ISO */
      finalizado: "fld2vzudQAiQSh4qq",
    },
    choices: {
      tipo: ["Factura A", "Nota de Crédito A"],
      ambiente: ["Homologación", "Producción"],
      estado: ["En proceso", "Autorizada", "Rechazada", "Incierta", "Anulada"],
    },
  },

  /**
   * Plan de cuentas (CC-F6-01, `scripts/setup-plan-de-cuentas.mjs`). El rubro (1 a 6), el nivel y la
   * cuenta madre NO se guardan: se derivan del código (lib/contabilidad/plan-de-cuentas.ts). Solo Admin
   * (CONTABLE_FIELDS). Los S/N son checkbox, como Categorías › «Requiere proyecto».
   */
  planDeCuentas: {
    id: "tblUULwrSfkwV1IT6",
    name: "Plan de cuentas",
    fields: {
      /** Primario. Único y obligatorio (lo hace cumplir la app). */
      codigo: "fldfLfmldOz0VxpsZ",
      nombre: "fldgCARb2KlysIyHB",
      /** singleSelect: ver `choices.tipo` */
      tipo: "fldgLMtUnxsGD3Qlu",
      /** checkbox (S/N) */
      imputable: "fldAxT2AXYjsUnzs0",
      /** singleSelect: ver `choices.rubroEr` */
      rubroEr: "fldpCEcDclPZAqu0q",
      /** checkbox (S/N) */
      requiereUn: "fldbHCF0uSZj8DpG2",
      /** checkbox (S/N) */
      requiereProyecto: "fldEWQW1KTzm90uQS",
      observaciones: "fld2qfqYpMXV9jNVl",
      /** singleSelect: ver `choices.moneda` */
      moneda: "fldJ6SRsCBEf2aVFy",
      /** checkbox (S/N) */
      regularizadora: "fld0aRcXGiOaY5lcC",
      /** singleSelect: ver `choices.estado` */
      estado: "fldAYeghknlLQw4lh",
      /** Link inverso «Líneas de asiento» (Líneas de asiento.Cuenta, CC-F6-02a). Contable: solo Admin; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      lineasDeAsiento: "fldxxZjC7k8bMJXVE",
      /** Link inverso de Ventas › «Categoría cuenta» (CC-F6-04a; lo creó Airtable, se llama «Ventas»). Contable, solo lectura; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      ventasCategoria: "fldmR2WSVa16Ehcey",
      /** Link inverso de Ventas › «Cuenta Otros Tributos» (CC-F6-04a; lo creó Airtable). Contable, solo lectura; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      ventasOtrosTributos: "fldiuf1Ro4RKMSape",
      /** Link inverso de Compras › «Categoría cuenta» (CC-F6-05a; lo creó Airtable, se llama «Compras»). Contable, solo lectura; nunca se lee, muestra ni escribe fuera de lib/contabilidad. */
      comprasCategoria: "fld2aXeqDJh94uSHE",
      /** Link inverso de Compras › «Forma de pago» (CC-F6-05a; lo creó Airtable, se llama «Compras 2»). Igual que `comprasCategoria`. */
      comprasFormaDePago: "fldVAl7RbyFs6XaMC",
      /** Link inverso de Compras › «Cuenta Otros Tributos» (CC-F6-05a; lo creó Airtable, se llama «Compras 3»). Igual que `comprasCategoria`. */
      comprasOtrosTributos: "fldL6tFATiyAs69ji",
      /** Link inverso de Tesorería › «Cuenta contable» (CC-F6-06a; lo creó Airtable). Igual que `comprasCategoria`. */
      tesoreriaCuentaContable: "fldFnclX0xgv60Dcr",
    },
    choices: {
      tipo: ["Activo", "Pasivo", "PN", "Ingreso", "Egreso"],
      rubroEr: [
        "Ingresos por servicios",
        "Otros ingresos",
        "Costo de servicios",
        "Gastos de administración",
        "Gastos de comercialización",
        "Resultados financieros",
        "Impuesto a las ganancias",
        "Otros ingresos y egresos",
      ],
      moneda: ["ARS", "USD", "Ambas"],
      estado: ["Activa", "Inactiva"],
    },
  },
  /**
   * Asientos (CC-F6-02a, `scripts/setup-asientos.mjs`, `--verify`). Solo Admin (CONTABLE_FIELDS).
   * El número de asiento NO se guarda: se calcula al leer, por Fecha y después por el `createdTime`
   * del registro (la Meta API no crea campos createdTime, y la API lo devuelve en todo registro).
   * Venta, Compra y Tesorería: a lo sumo uno de los tres por asiento (regla de la app).
   */
  asientos: {
    id: "tblGesiLfVCJvcXSj",
    name: "Asientos",
    fields: {
      /** primario */
      concepto: "fldX0TP2gGnfpxeau",
      /** date */
      fecha: "fldH0w9VewyQRiMW1",
      /** singleSelect: ver `choices.origen` */
      origen: "fld5a4YS29yoozIdJ",
      /** link → Ventas (un solo registro, regla de la app) */
      venta: "fldZsb17WUuhnETyO",
      /** link → Compras */
      compra: "fldcz3eOqqgQdPQBe",
      /** link → Tesorería */
      tesoreria: "fldO8fFJQbTTpC0dR",
      /** singleSelect: ver `choices.estado` */
      estado: "fldmSPdLQy0XZfy0h",
      /** singleSelect: ver `choices.clase` */
      clase: "fldkbWBz7GM8EQ7KD",
      /** email del usuario que lo creó (lo escribe el servidor) */
      creadoPor: "fldweN68YdOXn2p5d",
      /** Link inverso (solo lectura): Líneas de asiento.asiento. */
      lineas: "fldYXKv3xuRaWO0zc",
      /** Link inverso (solo lectura): Cierres mensuales.asientoAjuste. */
      cierresMensuales: "fldR37lMO9o1l0cnz",
    },
    choices: {
      origen: ["Venta", "Compra", "Tesorería", "Migración", "Apertura", "Cierre"],
      estado: ["Vigente", "Anulado"],
      clase: ["Normal", "No documentado"],
    },
  },

  /** Líneas de asiento (CC-F6-02a): Debe y Haber en pesos (number, 2 decimales, como los importes de Ventas). Solo Admin. */
  lineasAsiento: {
    id: "tblrmgYGuKCuyS7fV",
    name: "Líneas de asiento",
    fields: {
      /** primario; number entero */
      orden: "fldxDUXm9ElAxSr3c",
      /** link → Asientos */
      asiento: "fld4KsTgOwA7hDzIk",
      /** link → Plan de cuentas */
      cuenta: "fldqxIWnvnNtXMwOr",
      /** number, 2 decimales (ARS) */
      debe: "fldG7eFwgATIhUnYo",
      /** number, 2 decimales (ARS) */
      haber: "fldNf5WWVe7re4lBB",
      /** singleSelect: ver `choices.monedaOriginal` */
      monedaOriginal: "fldAia4enyJlUg5uf",
      /** number, 2 decimales */
      importeMonedaOriginal: "fldq22BmhTaeywMKX",
      /** number, 4 decimales (como Tipo Cambio de Ventas/Compras) */
      tc: "fld5arEFrqtHaBDww",
      /** link → Unidades de negocio («UN») */
      unidadNegocio: "fldOIgizOZ4KXPwCO",
      /** link → Proyectos */
      proyecto: "fldfIVXlBiBExCYQ2",
      /** link → Clientes */
      cliente: "fldndaTp42QWGW6Dm",
      /** link → Proveedores */
      proveedor: "fldZhRrcU0Z9BtXAy",
    },
    choices: {
      monedaOriginal: ["ARS", "USD"],
    },
  },

  /** Aplicaciones (CC-F6-02a): un movimiento de Tesorería aplicado a una Venta o Compra. Solo Admin. */
  aplicaciones: {
    id: "tblgOcd3WtBn3XY8Z",
    name: "Aplicaciones",
    fields: {
      /** primario; number, 2 decimales */
      importeAplicado: "fldfx3oRoKqcRL6xr",
      /** link → Tesorería */
      movimientoTesoreria: "fldnglfhAYi4lTSqF",
      /** link → Ventas */
      venta: "fldVwMbow8QeYmWcM",
      /** link → Compras */
      compra: "fldZJUD9MwG4siiiI",
    },
  },

  /** Cierres mensuales (CC-F6-02a). Solo Admin. */
  cierresMensuales: {
    id: "tblcKjoRVrqerO5dP",
    name: "Cierres mensuales",
    fields: {
      /** primario; "AAAA-MM" (la convención de mes de la app) */
      mes: "fldj0fqnjPwffYh54",
      /** number, 4 decimales */
      tcCierre: "fldDzYGODfNM7rhW2",
      /** link → Asientos */
      asientoAjuste: "fldQQrpK86F6bGyx6",
      /** singleSelect: ver `choices.estado` */
      estado: "fldajqYGioNViOo8s",
      /** email del usuario que cerró (lo escribe el servidor) */
      cerradoPor: "fldMTEgKdKBhwlp1E",
      /** date */
      fechaCierre: "fldaLxu1ykW0sPcUf",
    },
    choices: {
      estado: ["Cerrado", "Reabierto"],
    },
  },
} as const;

type Tables = typeof TABLES;
export type TableKey = keyof Tables;
export type TableId = Tables[TableKey]["id"];
export type FieldId = {
  [K in TableKey]: Tables[K]["fields"][keyof Tables[K]["fields"]];
}[TableKey];

const F = {
  tesoreria: TABLES.tesoreria.fields,
  usuarios: TABLES.usuarios.fields,
  proyectos: TABLES.proyectos.fields,
  horas: TABLES.horas.fields,
};

/**
 * Campos que llena Airtable solo (autoNumber y createdTime): Airtable rechaza
 * cualquier escritura. Nunca se envían en escrituras (guard en payload.ts).
 * En la base no hay campos fórmula, rollup, lookup ni count: todo cálculo vive en
 * la app (AGENTS.md). Si se agrega un campo que llena Airtable, va acá.
 */
export const COMPUTED_FIELDS: ReadonlySet<string> = new Set<FieldId>([
  F.horas.numero,
  F.horas.creado,
  F.tesoreria.numero,
]);

/**
 * Links inversos: "quién apunta a este registro". Se leen (chequeo de
 * referencias antes de borrar, listas) pero nunca se escriben desde esta tabla.
 * Es también la lista de referencias que bloquean un borrado.
 */
export const REFERENCE_FIELDS = {
  // Como Horas › «Cargado por»: un usuario con sincronizaciones ARCA no se borra (se desactiva).
  usuarios: [F.usuarios.horasReverse, F.usuarios.horas2Reverse, F.usuarios.sincronizacionesArca, F.usuarios.comprobantesEmitidos],
  socios: [TABLES.socios.fields.usuarios, TABLES.socios.fields.compras, TABLES.socios.fields.tesoreria],
  // CC-F6-02b: Clientes, Proveedores, Proyectos y Unidades de negocio con líneas de asiento no se borran
  // (lib/contabilidad/server/referencias.ts). Ventas, Compras y Tesorería no: su borrado arrastrará el
  // asiento (F6-04/05/06). Plan de cuentas: `bloqueoBorradoCuenta`.
  unidadesNegocio: [
    TABLES.unidadesNegocio.fields.proyectos,
    TABLES.unidadesNegocio.fields.ventas,
    TABLES.unidadesNegocio.fields.compras,
    TABLES.unidadesNegocio.fields.lineasDeAsiento,
  ],
  categorias: [
    TABLES.categorias.fields.tiposOperacion,
    TABLES.categorias.fields.ventas,
    TABLES.categorias.fields.compras,
    TABLES.categorias.fields.tesoreria,
    TABLES.categorias.fields.proveedores,
  ],
  cuentas: [TABLES.cuentas.fields.tesoreria],
  tiposComprobante: [TABLES.tiposComprobante.fields.ventas, TABLES.tiposComprobante.fields.compras],
  // CC-F5-10: un cliente con comprobantes emitidos no se borra (se pasa a Inactivo).
  clientes: [TABLES.clientes.fields.proyectos, TABLES.clientes.fields.ventas, TABLES.clientes.fields.tesoreria, TABLES.clientes.fields.comprobantesEmitidos, TABLES.clientes.fields.lineasDeAsiento],
  tiposOperacion: [TABLES.tiposOperacion.fields.tesoreria],
  proyectos: [F.proyectos.usuarios, TABLES.proyectos.fields.ventas, TABLES.proyectos.fields.compras, TABLES.proyectos.fields.horas, TABLES.proyectos.fields.lineasDeAsiento],
  proveedores: [TABLES.proveedores.fields.compras, TABLES.proveedores.fields.tesoreria, TABLES.proveedores.fields.lineasDeAsiento],
  parametros: [],
  // CC-F5-10: una Venta registrada desde una factura emitida no se borra. Nadie apunta a Compras.
  ventas: [TABLES.ventas.fields.comprobantesEmitidos],
  compras: [],
  // Nadie apunta a Tesorería.
  tesoreria: [],
  // CC-F5-10: una hora facturada (Producción) no se borra.
  horas: [F.horas.comprobantesEmitidos],
  intentosLogin: [],
  // Nadie apunta a Leads.
  leads: [],
  // Nadie apunta a Sincronizaciones ARCA.
  sincronizacionesArca: [],
  // Una factura corregida por una Nota de Crédito no se borra (la app no borra facturas autorizadas).
  comprobantesEmitidos: [TABLES.comprobantesEmitidos.fields.corregidoPor],
  // El inverso «Líneas de asiento» no está acá: el borrado lo bloquea `bloqueoBorradoCuenta`
  // (lib/contabilidad/server/plan-de-cuentas.ts) con la cantidad en el mensaje.
  planDeCuentas: [],
  // Tablas contables: la app las escribe solo desde lib/contabilidad/server/asientos.ts (sin ABM).
  asientos: [],
  lineasAsiento: [],
  aplicaciones: [],
  cierresMensuales: [],
} as const satisfies Record<TableKey, readonly FieldId[]>;

/**
 * Links inversos que no bloquean el borrado (no están en REFERENCE_FIELDS): Clientes › Leads.
 * Un cliente creado desde un lead se sigue borrando como hoy (CC-F4-06).
 */
export const INVERSE_ONLY_FIELDS = [TABLES.clientes.fields.leads] as const satisfies readonly FieldId[];

/**
 * Links inversos que crearon las tablas contables (CC-F6-02a): 11 en tablas existentes (Plan de
 * cuentas, Ventas, Compras, Tesorería, Unidades de negocio, Proyectos, Clientes, Proveedores) y 2
 * dentro de Asientos; y (CC-F6-04a) 2 en Plan de cuentas, de los links contables de Ventas. Airtable los crea solo; no se borran ni se renombran. Son contables (solo
 * Admin), de solo lectura, y ninguna pantalla, ABM, lista, exportación ni reporte existente los lee
 * ni los muestra (test/tablas-contables.test.ts). Los de Clientes, Proveedores, Proyectos y Unidades de
 * negocio bloquean el borrado (REFERENCE_FIELDS, CC-F6-02b).
 */
export const CONTABLE_INVERSE_FIELDS = [
  TABLES.planDeCuentas.fields.lineasDeAsiento,
  TABLES.ventas.fields.asientos,
  TABLES.ventas.fields.aplicaciones,
  TABLES.compras.fields.asientos,
  TABLES.compras.fields.aplicaciones,
  TABLES.tesoreria.fields.asientos,
  TABLES.tesoreria.fields.aplicaciones,
  TABLES.unidadesNegocio.fields.lineasDeAsiento,
  TABLES.proyectos.fields.lineasDeAsiento,
  TABLES.clientes.fields.lineasDeAsiento,
  TABLES.proveedores.fields.lineasDeAsiento,
  TABLES.asientos.fields.lineas,
  TABLES.asientos.fields.cierresMensuales,
  // CC-F6-04a: los inversos en Plan de cuentas de los links contables de Ventas.
  TABLES.planDeCuentas.fields.ventasCategoria,
  TABLES.planDeCuentas.fields.ventasOtrosTributos,
  // CC-F6-05a: los inversos en Plan de cuentas de los links contables de Compras.
  TABLES.planDeCuentas.fields.comprasCategoria,
  TABLES.planDeCuentas.fields.comprasFormaDePago,
  TABLES.planDeCuentas.fields.comprasOtrosTributos,
  // CC-F6-06a: el inverso en Plan de cuentas de Tesorería › «Cuenta contable».
  TABLES.planDeCuentas.fields.tesoreriaCuentaContable,
] as const satisfies readonly FieldId[];

/**
 * Links contables PROPIOS en tablas existentes (CC-F6-04a): se escriben (los escribirá F6-04b desde
 * lib/contabilidad), así que no son de solo lectura; pero son contables: solo Admin (CONTABLE_FIELDS y
 * RESTRICTED_FIELDS) y, como los inversos, ninguna pantalla, lista, exportación ni reporte existente los
 * lee ni los muestra (test/tablas-contables.test.ts).
 */
export const CONTABLE_LINK_FIELDS = [
  TABLES.ventas.fields.categoriaCuenta,
  TABLES.ventas.fields.cuentaOtrosTributos,
  // CC-F6-05a: los links contables de Compras (los escribirán F6-05b/05c).
  TABLES.compras.fields.categoriaCuenta,
  TABLES.compras.fields.formaDePago,
  TABLES.compras.fields.cuentaOtrosTributos,
  // CC-F6-06a: el link contable de Tesorería.
  TABLES.tesoreria.fields.cuentaContable,
] as const satisfies readonly FieldId[];

/** Tablas contables de Fase 6: todos sus campos son solo Admin (CONTABLE_FIELDS). */
export const CONTABLE_TABLES = ["planDeCuentas", "asientos", "lineasAsiento", "aplicaciones", "cierresMensuales"] as const satisfies readonly TableKey[];

/** Links inversos que se leen pero nunca se escriben desde la app. */
export const READ_ONLY_FIELDS: ReadonlySet<string> = new Set<FieldId>([
  ...Object.values(REFERENCE_FIELDS).flat(),
  ...INVERSE_ONLY_FIELDS,
  ...CONTABLE_INVERSE_FIELDS,
]);

/** Campos que nunca se devuelven a nadie (ni Admin ni Empleado). */
export const SECRET_FIELDS: ReadonlySet<string> = new Set<FieldId>([F.usuarios.passwordHash]);

/**
 * Campos que nunca se devuelven a un Empleado. Incluye SECRET_FIELDS, que
 * tampoco se devuelven a un Admin.
 */
export const RESTRICTED_FIELDS: ReadonlySet<string> = new Set<FieldId>([
  ...(SECRET_FIELDS as ReadonlySet<FieldId>),
  F.proyectos.valorHora,
  F.proyectos.monedaValorHora,
  /** Segunda barrera: el camino del Empleado ya no lo lee (criterio 7 de Fase 1). */
  F.proyectos.cliente,
  /** Estado de facturación de Horas (CC-F4-08): el camino del Empleado no lo lee ni lo devuelve. */
  F.horas.estadoFacturacion,
  /** Sincronizaciones ARCA (CC-F5-03): solo Admin; segunda barrera si algún camino de Empleado leyera Usuarios. */
  F.usuarios.sincronizacionesArca,
  ...(Object.values(TABLES.sincronizacionesArca.fields) as FieldId[]),
  /** Comprobantes emitidos (CC-F5-10): solo Admin. */
  F.usuarios.comprobantesEmitidos,
  F.horas.comprobantesEmitidos,
  ...(Object.values(TABLES.comprobantesEmitidos.fields) as FieldId[]),
  /** Tablas contables (CC-F6-01, CC-F6-02a), sus inversos y los links contables de Ventas (CC-F6-04a): solo Admin (además de CONTABLE_FIELDS). */
  ...CONTABLE_TABLES.flatMap((t) => Object.values(TABLES[t].fields) as FieldId[]),
  ...CONTABLE_INVERSE_FIELDS,
  ...CONTABLE_LINK_FIELDS,
  /** Compras › «Asignación» (CC-F6-05a): solo Admin. */
  TABLES.compras.fields.asignacion,
  /** Tesorería › «Tipo contable» y «TC asignado» (CC-F6-06a): solo Admin. */
  TABLES.tesoreria.fields.tipoContable,
  TABLES.tesoreria.fields.tcAsignado,
]);

/**
 * Campos de tablas contables (Fase 6): solo los lee un Admin. Empleado y Cliente no leen
 * ninguna tabla contable (`canReadField`, lib/airtable/access.ts). Cada tabla contable nueva va acá.
 */
export const CONTABLE_FIELDS: ReadonlySet<string> = new Set<FieldId>([
  ...CONTABLE_TABLES.flatMap((t) => Object.values(TABLES[t].fields) as FieldId[]),
  ...CONTABLE_INVERSE_FIELDS,
  ...CONTABLE_LINK_FIELDS,
]);

/** fieldId → tableId, para validar que un campo pertenece a la tabla que se escribe. */
export const FIELD_TABLE: ReadonlyMap<string, TableId> = new Map(
  Object.values(TABLES).flatMap((table) =>
    Object.values(table.fields).map((fieldId) => [fieldId, table.id] as const),
  ),
);

export const TABLE_IDS: ReadonlySet<string> = new Set(Object.values(TABLES).map((t) => t.id));
