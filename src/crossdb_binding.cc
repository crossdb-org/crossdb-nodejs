#include <napi.h>
#include <crossdb.h>
#include <string>
#include <vector>
#include <sstream>
#include <cassert>
#include <cstring>
#include <memory>

std::vector<std::string> str_split(const std::string &str, char delim)
{
    std::vector<std::string> tokens;
    std::stringstream ss(str);
    std::string token;

    while (std::getline(ss, token, delim))
    {
        tokens.push_back(token);
    }
    return tokens;
}

class Connection : public Napi::ObjectWrap<Connection>
{
public:
    static Napi::Object Init(Napi::Env env, Napi::Object exports)
    {
        Napi::Function func = DefineClass(env, "Connection",
                                          {InstanceMethod("exec", &Connection::Exec),
                                           InstanceMethod("close", &Connection::Close),
                                           InstanceMethod("begin", &Connection::Begin),
                                           InstanceMethod("commit", &Connection::Commit),
                                           InstanceMethod("rollback", &Connection::Rollback),
                                           InstanceMethod("version", &Connection::Version)});

        exports.Set("Connection", func);
        return exports;
    }

    Connection(const Napi::CallbackInfo &info) : Napi::ObjectWrap<Connection>(info)
    {
        Napi::Env env = info.Env();
        std::string dbPath = info[0].As<Napi::String>().Utf8Value();

        conn = xdb_open(dbPath.c_str());
        if (conn == nullptr)
        {
            Napi::TypeError::New(env, "Failed to open database").ThrowAsJavaScriptException();
        }
    }

    ~Connection()
    {
        if (conn)
        {
            xdb_close(conn);
        }
    }

private:
    xdb_conn_t *conn;
    xdb_res_t *res;

    Napi::Value Exec(const Napi::CallbackInfo &info)
    {
        Napi::Env env = info.Env();

        if (info.Length() < 1 || !info[0].IsString())
        {
            Napi::TypeError::New(env, "SQL query string expected").ThrowAsJavaScriptException();
            return env.Null();
        }

        std::string sql = info[0].As<Napi::String>().Utf8Value();
        Napi::Array results = Napi::Array::New(env);
        int statementIndex = 0;
        // Splitting example
        auto tokens = str_split(sql, ';');
        for (const auto &token : tokens)
        {
            res = xdb_exec(conn, token.c_str());
            if (res == nullptr)
            {
                Napi::Error::New(env, "Failed to execute SQL command").ThrowAsJavaScriptException();
                return env.Null();
            }

            if (xdb_errcode(res) != 0)
            {
                std::string errMsg = xdb_errmsg(res);
                int errCode = xdb_errcode(res);
                xdb_free_result(res); // Liberare la risorsa
                Napi::Error::New(env, "SQL error " + std::to_string(errCode) + ": " + errMsg).ThrowAsJavaScriptException();
                return env.Null();
            }

            Napi::Array result = Napi::Array::New(env);
            int rowIndex = 0;
            int colCount = xdb_column_count(res);

            // Itera attraverso tutte le righe del risultato (solo per statement con colonne, es. SELECT)
            xdb_row_t *row = nullptr;
            while (colCount > 0 && (row = xdb_fetch_row(res)) != nullptr)
            {
                Napi::Object rowObj = Napi::Object::New(env);

                // Processa ogni colonna per la riga corrente
                for (int i = 0; i < colCount; ++i)
                {
                    xdb_type_t colType = xdb_column_type(res, static_cast<uint16_t>(i));
                    const char *colName = xdb_column_name(res, static_cast<uint16_t>(i));
                    Napi::Value value;

                    switch (colType)
                    {
                    case XDB_TYPE_INT:
                        value = Napi::Number::New(env, xdb_column_int(res, row, static_cast<uint16_t>(i)));
                        break;
                    case XDB_TYPE_BIGINT:
                        value = Napi::Number::New(env, xdb_column_int64(res, row, static_cast<uint16_t>(i)));
                        break;
                    case XDB_TYPE_FLOAT:
                        value = Napi::Number::New(env, xdb_column_float(res, row, static_cast<uint16_t>(i)));
                        break;
                    case XDB_TYPE_DOUBLE:
                        value = Napi::Number::New(env, xdb_column_double(res, row, static_cast<uint16_t>(i)));
                        break;
                    case XDB_TYPE_CHAR:
                        value = Napi::String::New(env, xdb_column_str(res, row, static_cast<uint16_t>(i)));
                        break;
                    default:
                        value = env.Null();
                        break;
                    }
                    rowObj.Set(Napi::String::New(env, colName), value);
                }
                result.Set(rowIndex++, rowObj);
            }

            xdb_free_result(res); // Rilascia il risultato una volta completato
            results.Set(statementIndex++, result);
        }

        return results;
    }

    void Close(const Napi::CallbackInfo &info)
    {
        if (conn)
        {
            xdb_close(conn);
            conn = nullptr;
        }
    }

    Napi::Value Begin(const Napi::CallbackInfo &info)
    {
        if (xdb_begin(conn) != 0)
        {
            Napi::Error::New(info.Env(), "Failed to begin transaction").ThrowAsJavaScriptException();
        }
        return info.Env().Null();
    }

    Napi::Value Commit(const Napi::CallbackInfo &info)
    {
        if (xdb_commit(conn) != 0)
        {
            Napi::Error::New(info.Env(), "Failed to commit transaction").ThrowAsJavaScriptException();
        }
        return info.Env().Null();
    }

    Napi::Value Rollback(const Napi::CallbackInfo &info)
    {
        if (xdb_rollback(conn) != 0)
        {
            Napi::Error::New(info.Env(), "Failed to rollback transaction").ThrowAsJavaScriptException();
        }
        return info.Env().Null();
    }

    Napi::Value Version(const Napi::CallbackInfo &info)
    {
        Napi::Env env = info.Env();
        std::string vv = xdb_version();
        return Napi::String::New(env, vv);
    }
};

Napi::Object InitAll(Napi::Env env, Napi::Object exports)
{
    Connection::Init(env, exports);
    return exports;
}

NODE_API_MODULE(crossdb, InitAll)
